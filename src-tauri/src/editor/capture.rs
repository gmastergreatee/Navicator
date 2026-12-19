//! Per-batch tiberius message capture via `tracing` subscribers.
//!
//! tiberius emits `tracing` events during the handshake and per response
//! (env changes, login ACK, feature-ext ACK, packet-level TRACEs). The runner
//! wants only the *useful* ones for the messages tab, so [`classify`] keeps an
//! event iff:
//!
//! - the target starts with `tiberius` (skip other crates' events),
//! - the level is strictly between TRACE and ERROR — the capture set is
//!   {DEBUG, INFO, WARN}. ERROR is excluded on purpose: `BatchOutcome.error`
//!   already carries the server error text, and a multi-error batch would
//!   otherwise duplicate every subsequent error line (documented v1 limit).
//! - the message is not one of tiberius's fixed noise strings (see
//!   [`NOISE_PREFIXES`], verified against tiberius 0.13's
//!   `tds/codec/token.rs` + `token_env_change.rs` Display impls),
//! - the message is not the login ACK (`"<prog name> version <u32>"`).
//!
//! Two subscribers:
//!
//! - [`GateSubscriber`] — installed once at startup as the process-wide global
//!   default via [`install_global_subscriber`]. It lets everything through the
//!   macros' level and interest gates (`enabled` -> true, interest always,
//!   max-level hint TRACE) and then drops every event. Raising the process
//!   max level is load-bearing: `LevelFilter::current()` starts at OFF and
//!   `level_enabled!` gates every `event!`/`debug!`/etc. macro on it.
//! - [`CaptureSubscriber`] — attached to a single batch's query future via
//!   [`tracing::instrument::WithSubscriber`]. While that future is polled it
//!   is the thread-local default, so events dispatched inside the batch land
//!   in [`Subscriber::event`] and are filtered by [`classify`] into the
//!   shared message vector (read later with [`drain`]).
//!
//! The fine-grained filter runs inside `event()`, NOT `enabled()`;
//! `enabled()` stays `true` as a defensive secondary so the interest path can
//! never drop a message that `event()` would have kept.

use std::fmt;
use std::sync::{Arc, Mutex};

use tracing::field::{Field, Visit};
use tracing::level_filters::LevelFilter;
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Level, Metadata, Subscriber};

/// Only events whose target starts with this prefix are considered.
pub const TARGET_PREFIX: &str = "tiberius";

/// Exact prefixes of tiberius messages that carry no per-batch signal. These
/// are the `TokenEnvChange` Display strings plus the feature-ext ACK line.
pub const NOISE_PREFIXES: &[&str] = &[
    "Database change from",
    "Packet size change from",
    "SQL collation",
    "Begin transaction",
    "Commit transaction",
    "Rollback transaction",
    "Defect transaction",
    "Server requested routing to a new address",
    "Fallback mirror server",
    "Ignored env change",
    "FeatureExtAck with",
];

/// Pure classifier: `Some(message)` when the event should be captured.
///
/// Capture iff the target starts with [`TARGET_PREFIX`], the level is one of
/// DEBUG/INFO/WARN, the message is not a [`NOISE_PREFIXES`] prefix, and the
/// message is not a login ACK. tracing-core orders `Level` by VERBOSITY
/// (ERROR lowest, TRACE highest), so that set is the open interval
/// `Level::ERROR < level && level < Level::TRACE`.
pub fn classify(target: &str, level: Level, message: &str) -> Option<String> {
    if !target.starts_with(TARGET_PREFIX) {
        return None;
    }
    // `Level` orders by verbosity: ERROR < WARN < INFO < DEBUG < TRACE. The
    // capture set {DEBUG, INFO, WARN} is the OPEN interval, so test
    // `ERROR < level && level < TRACE` (TRACE and ERROR excluded).
    if !(Level::ERROR < level && level < Level::TRACE) {
        return None;
    }
    if NOISE_PREFIXES
        .iter()
        .any(|prefix| message.starts_with(prefix))
    {
        return None;
    }
    if is_login_ack(message) {
        return None;
    }
    Some(message.to_string())
}

/// tiberius logs the login ACK as `"{prog_name} version {u32}"` at DEBUG
/// (`tds/stream/token.rs`). Discriminate by requiring the text after the LAST
/// `" version "` to parse as a `u32`; real server versions are dotted
/// (`17.0.1000.7`) and never parse, so they are captured.
fn is_login_ack(message: &str) -> bool {
    match message.rfind(" version ") {
        Some(idx) => message[idx + " version ".len()..].parse::<u32>().is_ok(),
        None => false,
    }
}

/// Process-wide gate: lets every event through the macros' level and interest
/// gates, then drops it. Installed once via [`install_global_subscriber`].
pub struct GateSubscriber;

impl Subscriber for GateSubscriber {
    fn enabled(&self, _metadata: &Metadata<'_>) -> bool {
        true
    }

    fn max_level_hint(&self) -> Option<LevelFilter> {
        // Fold TRACE into the process-wide `LevelFilter::current()` when this
        // dispatch registers (`Dispatch::new` -> `register_dispatch`), so
        // `level_enabled!` passes every level for the rest of the process.
        Some(LevelFilter::TRACE)
    }

    fn register_callsite(
        &self,
        _metadata: &'static Metadata<'static>,
    ) -> tracing::subscriber::Interest {
        // Every callsite is of interest; the per-batch subscriber does the
        // fine-grained filtering inside `event()`.
        tracing::subscriber::Interest::always()
    }

    fn new_span(&self, _attrs: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }

    fn record(&self, _span: &Id, _values: &Record<'_>) {}

    fn record_follows_from(&self, _span: &Id, _follows: &Id) {}

    fn event(&self, _event: &Event<'_>) {}

    fn enter(&self, _span: &Id) {}

    fn exit(&self, _span: &Id) {}
}

/// Install [`GateSubscriber`] as the process-wide global default. Idempotent:
/// `set_global_default` succeeds once per process; later attempts fail and
/// the error is discarded. Must run before the first query so tiberius events
/// are never gated out by the initial OFF max level.
pub fn install_global_subscriber() {
    // `GateSubscriber.into()` goes through `Dispatch::new`, which registers
    // the dispatch (folding `max_level_hint` into `LevelFilter::current()`);
    // this then promotes it to the global default.
    let _ = tracing::dispatcher::set_global_default(GateSubscriber.into());
}

/// Per-batch capture: while attached to a future via
/// [`tracing::instrument::WithSubscriber`] it is the thread-local default, so
/// events dispatched inside that future are filtered by [`classify`] and
/// pushed into the shared message vector. Clone the handle with [`shared`] to
/// read (or [`drain`] it) once the future has completed.
pub struct CaptureSubscriber {
    messages: Arc<Mutex<Vec<String>>>,
}

impl CaptureSubscriber {
    pub fn new() -> Self {
        Self {
            messages: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// A handle to the shared message vector, to read after the future ends.
    pub fn shared(&self) -> Arc<Mutex<Vec<String>>> {
        self.messages.clone()
    }
}

impl Default for CaptureSubscriber {
    fn default() -> Self {
        Self::new()
    }
}

impl Subscriber for CaptureSubscriber {
    fn enabled(&self, _metadata: &Metadata<'_>) -> bool {
        // Defensive secondary: the real filtering happens in `event()`.
        true
    }

    fn new_span(&self, _attrs: &Attributes<'_>) -> Id {
        Id::from_u64(2)
    }

    fn record(&self, _span: &Id, _values: &Record<'_>) {}

    fn record_follows_from(&self, _span: &Id, _follows: &Id) {}

    fn event(&self, event: &Event<'_>) {
        let meta = event.metadata();
        if !self.enabled(meta) {
            return;
        }
        let mut extractor = MessageExtractor::default();
        event.record(&mut extractor);
        let Some(message) = extractor.message else {
            return;
        };
        if let Some(captured) = classify(meta.target(), *meta.level(), &message) {
            let mut guard = self
                .messages
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.push(captured);
        }
    }

    fn enter(&self, _span: &Id) {}

    fn exit(&self, _span: &Id) {}
}

/// Take everything captured so far, in emission order (poison-tolerant).
pub fn drain(shared: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
    let mut guard = shared
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    std::mem::take(&mut *guard)
}

/// Extracts the `"message"` field from an event. tiberius logs via
/// `event!(Level::X, "{}", ...)` — the format args value records through
/// `record_debug` (`{:?}` on `fmt::Arguments` renders the formatted text);
/// plain string values record through `record_str`. The first message field
/// wins.
#[derive(Default)]
struct MessageExtractor {
    message: Option<String>,
}

impl Visit for MessageExtractor {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" && self.message.is_none() {
            self.message = Some(value.to_string());
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        if field.name() == "message" && self.message.is_none() {
            self.message = Some(format!("{:?}", value));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing::callsite::{Callsite, Identifier};
    use tracing::event;
    use tracing::field;
    use tracing::instrument::WithSubscriber;
    use tracing::metadata::Kind;
    use tracing::subscriber::{Interest, with_default};

    /// Stand-in callsite so a `Metadata<'static>` can be built at const time.
    /// Its `metadata()` is never consulted by the code under test.
    struct DummyCallsite;

    impl Callsite for DummyCallsite {
        fn metadata(&self) -> &'static Metadata<'static> {
            &TEST_META
        }

        fn set_interest(&self, _interest: Interest) {}
    }

    static DUMMY: DummyCallsite = DummyCallsite;

    static TEST_META: Metadata<'static> = Metadata::new(
        "test_event",
        "tiberius::test",
        Level::DEBUG,
        None,
        None,
        None,
        field::FieldSet::new(&[], Identifier(&DUMMY)),
        Kind::EVENT,
    );

    #[test]
    fn classify_requires_tiberius_target() {
        assert!(classify("tiberius", Level::DEBUG, "x").is_some());
        assert!(classify("tiberius::tds::stream::token", Level::DEBUG, "x").is_some());
        assert!(classify("tiberiussomething", Level::DEBUG, "x").is_some());
        assert!(classify("tokio::runtime", Level::DEBUG, "x").is_none());
        assert!(classify("tracing", Level::DEBUG, "x").is_none());
        assert!(classify("", Level::DEBUG, "x").is_none());
        assert!(classify("Tiberius", Level::DEBUG, "x").is_none());
    }

    #[test]
    fn classify_level_bounds_are_open_interval() {
        assert!(classify("tiberius::x", Level::TRACE, "x").is_none());
        assert!(classify("tiberius::x", Level::DEBUG, "x").is_some());
        assert!(classify("tiberius::x", Level::INFO, "x").is_some());
        assert!(classify("tiberius::x", Level::WARN, "x").is_some());
        assert!(classify("tiberius::x", Level::ERROR, "x").is_none());
    }

    #[test]
    fn classify_noise_prefixes_are_exact_prefixes() {
        for prefix in NOISE_PREFIXES {
            assert!(
                classify("tiberius::x", Level::DEBUG, &format!("{prefix} something")).is_none(),
                "noise prefix not filtered: {prefix:?}"
            );
        }
        // Exact prefix with nothing after it is still filtered.
        assert!(classify("tiberius::x", Level::DEBUG, "Begin transaction").is_none());
        // Near misses are captured: prefix match is exact and case-sensitive.
        assert!(classify("tiberius::x", Level::DEBUG, "Database change fro").is_some());
        assert!(classify("tiberius::x", Level::DEBUG, "database change from X to Y").is_some());
        assert!(classify("tiberius::x", Level::DEBUG, "Packet size").is_some());
        // One letter short of the prefix — a true near miss, so captured.
        assert!(classify("tiberius::x", Level::DEBUG, "Begin transactio").is_some());
        // The plural STILL matches: prefix testing is a literal prefix, not a
        // word boundary, so "Begin transactions" is filtered.
        assert!(classify("tiberius::x", Level::DEBUG, "Begin transactions").is_none());
    }

    #[test]
    fn classify_login_ack_heuristic() {
        // Real login ACK shapes: "<prog> version <u32>" — filtered.
        assert!(
            classify(
                "tiberius::x",
                Level::DEBUG,
                "Microsoft SQL Server version 17000"
            )
            .is_none()
        );
        assert!(classify("tiberius::x", Level::DEBUG, "prog version 0").is_none());
        assert!(classify("tiberius::x", Level::DEBUG, "prog version 4294967295").is_none());
        // The LAST " version " wins.
        assert!(classify("tiberius::x", Level::DEBUG, "a version 1 b version 2").is_none());
        // Dotted server versions never parse as u32 — captured.
        assert!(
            classify(
                "tiberius::x",
                Level::DEBUG,
                "Microsoft SQL Server 17.0.1000.7"
            )
            .is_some()
        );
        assert!(
            classify(
                "tiberius::x",
                Level::DEBUG,
                "Microsoft SQL Server version 17.0.1000.7"
            )
            .is_some()
        );
        // Out-of-u32 and non-numeric suffixes are captured.
        assert!(classify("tiberius::x", Level::DEBUG, "prog version 4294967296").is_some());
        assert!(classify("tiberius::x", Level::DEBUG, "prog version abc").is_some());
        // No " version " at all — captured.
        assert!(classify("tiberius::x", Level::DEBUG, "version").is_some());
        assert!(classify("tiberius::x", Level::DEBUG, "hello version").is_some());
    }

    #[test]
    fn classify_combined_gate() {
        assert_eq!(
            classify(
                "tiberius::tds::stream::token",
                Level::WARN,
                "Server requested routing to a new address: 1.2.3.4"
            )
            .as_deref(),
            None
        );
        assert_eq!(
            classify("tiberius::tds::stream::token", Level::WARN, "Some warning").as_deref(),
            Some("Some warning")
        );
    }

    // ===== PART 2: subscriber shapes, drain semantics =====

    /// An empty `ValueSet` matching [`TEST_META`]'s empty field set, for
    /// exercising the no-op subscriber methods without real values.
    fn empty_valueset() -> field::ValueSet<'static> {
        TEST_META.fields().value_set_all(&[])
    }

    #[test]
    fn gate_subscriber_shape() {
        let gate = GateSubscriber;
        assert!(Subscriber::enabled(&gate, &TEST_META));
        // The hint is what `Dispatch::new` folds into the process MAX_LEVEL.
        assert!(gate.max_level_hint() == Some(LevelFilter::TRACE));
        assert!(Subscriber::register_callsite(&gate, &TEST_META).is_always());
        assert_eq!(
            Subscriber::new_span(&gate, &Attributes::new(&TEST_META, &empty_valueset())),
            Id::from_u64(1)
        );
        // No-op methods must not panic on any input shape.
        let values = empty_valueset();
        Subscriber::record(&gate, &Id::from_u64(1), &Record::new(&values));
        Subscriber::record_follows_from(&gate, &Id::from_u64(1), &Id::from_u64(2));
        Subscriber::event(&gate, &Event::new(&TEST_META, &values));
        Subscriber::enter(&gate, &Id::from_u64(1));
        Subscriber::exit(&gate, &Id::from_u64(1));
    }

    #[test]
    fn capture_subscriber_default_shared_and_enabled() {
        let capture = CaptureSubscriber::default();
        let a = capture.shared();
        let b = capture.shared();
        assert!(
            Arc::ptr_eq(&a, &b),
            "shared() must hand out clones of one Arc"
        );
        assert!(Subscriber::enabled(&capture, &TEST_META));
        assert_eq!(
            Subscriber::new_span(&capture, &Attributes::new(&TEST_META, &empty_valueset())),
            Id::from_u64(2)
        );
    }

    #[test]
    fn drain_takes_everything_in_order_then_empties() {
        let capture = CaptureSubscriber::new();
        let shared = capture.shared();
        {
            let mut guard = shared.lock().unwrap();
            guard.push("first".into());
            guard.push("second".into());
            guard.push("third".into());
        }
        assert_eq!(
            drain(&shared),
            vec!["first".to_string(), "second".into(), "third".into()]
        );
        assert!(drain(&shared).is_empty());
    }

    #[test]
    fn drain_is_poison_tolerant() {
        let capture = CaptureSubscriber::new();
        let shared = capture.shared();
        shared.lock().unwrap().push("before poison".into());
        let killer = {
            let shared2 = Arc::clone(&shared);
            std::thread::spawn(move || {
                let _guard = shared2.lock().unwrap();
                panic!("poison the mutex");
            })
        };
        assert!(killer.join().is_err());
        // The lock is poisoned; drain must still recover the contents.
        assert_eq!(drain(&shared), vec!["before poison".to_string()]);
    }

    // ===== PART 2B: end-to-end capture through the real macros =====
    //
    // Every emitting test installs the global gate FIRST: `LevelFilter::current()`
    // starts at OFF, and `level_enabled!` would drop every event before any
    // subscriber sees it. `install_global_subscriber` is idempotent, so the
    // parallel test harness cannot race the install.

    #[test]
    fn install_global_subscriber_raises_max_level_and_is_idempotent() {
        install_global_subscriber();
        install_global_subscriber(); // second call: set_global_default fails, discarded
        assert!(
            LevelFilter::current() == LevelFilter::TRACE,
            "GateSubscriber's max-level hint must raise the process MAX_LEVEL"
        );
    }

    #[test]
    fn e2e_capture_applies_full_filter() {
        install_global_subscriber();
        let capture = CaptureSubscriber::new();
        let shared = capture.shared();
        with_default(capture, || {
            event!(target: "tiberius::test", Level::INFO, "useful message");
            event!(target: "tiberius::test", Level::DEBUG, "Database change from [dbo] to [master]");
            event!(target: "tiberius::test", Level::TRACE, "packet trace noise");
            event!(target: "tiberius::test", Level::ERROR, "server error text");
            event!(target: "tokio::runtime", Level::INFO, "wrong target");
            event!(target: "tiberius::test", Level::DEBUG, "Microsoft SQL Server version 17000");
        });
        assert_eq!(drain(&shared), vec!["useful message".to_string()]);
    }

    #[test]
    fn e2e_kv_message_field_is_captured_kv_only_is_not() {
        install_global_subscriber();
        let capture = CaptureSubscriber::new();
        let shared = capture.shared();
        with_default(capture, || {
            // Braces form: explicit `message` via format_args plus an extra kv.
            // `{:?}` on fmt::Arguments renders the formatted text.
            event!(target: "tiberius::test", Level::INFO, { message = format_args!("val {}", 7), extra = 42 });
            // kv-only form: no `message` field is synthesized -> not captured.
            event!(target: "tiberius::test", Level::INFO, extra = 42);
        });
        assert_eq!(drain(&shared), vec!["val 7".to_string()]);
    }

    #[tokio::test]
    async fn e2e_with_subscriber_captures_during_poll_only() {
        install_global_subscriber();
        let capture = CaptureSubscriber::new();
        let shared = capture.shared();
        let fut = async {
            event!(target: "tiberius::test", Level::INFO, "captured during poll");
            event!(target: "tiberius::test", Level::DEBUG, "Database change from 1 to 2");
            42
        };
        let result = fut.with_subscriber(capture).await;
        assert_eq!(result, 42);
        assert_eq!(drain(&shared), vec!["captured during poll".to_string()]);
        // After the future completes the thread-local default is restored; a
        // subsequent event goes to the global gate and is dropped.
        event!(target: "tiberius::test", Level::INFO, "after poll");
        assert!(drain(&shared).is_empty());
    }

    #[test]
    fn events_emitted_after_scope_end_are_not_captured() {
        install_global_subscriber();
        let capture = CaptureSubscriber::new();
        let shared = capture.shared();
        with_default(capture, || {
            event!(target: "tiberius::test", Level::INFO, "inside scope");
        });
        event!(target: "tiberius::test", Level::INFO, "outside scope");
        assert_eq!(drain(&shared), vec!["inside scope".to_string()]);
    }
}
