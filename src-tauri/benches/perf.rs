//! Perf pass §6 microbenchmarks (docs/post-v1/performance.md test contract:
//! "criterion for Rust helpers"). Run: cargo bench (from src-tauri).

use criterion::{black_box, criterion_group, criterion_main, Criterion};
use navicator_lib::driver::mssql::hex;

/// Binary-cell encoding on a 4 KiB BLOB — the hot path the lookup-table
/// fix (perf pass §6) targets.
fn hex_blob_bench(c: &mut Criterion) {
    let blob: Vec<u8> = (0..4096u32).map(|i| (i & 0xff) as u8).collect();
    c.bench_function("hex_4kib_blob", |b| b.iter(|| hex(black_box(&blob))));
}

criterion_group!(benches, hex_blob_bench);
criterion_main!(benches);
