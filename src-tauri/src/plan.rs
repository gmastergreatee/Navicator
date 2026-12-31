//! Execution-plan parsing (roadmap R2.1).
//!
//! SQL Server answers `SET SHOWPLAN_XML ON` with a ShowPlan XML document:
//! nested `<RelOp>` elements describe the operator tree (root at the top,
//! inputs as children). This module parses that XML into an engine-neutral
//! [`PlanNode`] forest — the same "no engine vocabulary in wire types" rule
//! as [`crate::driver::types`]: the parser only reads the attributes SQL
//! Server emits, everything else is ignored.
//!
//! v1 parses ESTIMATED plans only (R2.2 adds actual-plan capture); the
//! `mode` distinction never reaches this code because the wire shape is the
//! same either way.

use serde::{Deserialize, Serialize};

use crate::driver::types::RowSet;

/// One operator in an execution plan. `operator` is the engine's physical
/// operator name (falling back to the logical one); `cost`/`rows` are the
/// optimizer estimates (`None` when the engine reported nothing — the UI
/// hides what it does not have rather than guessing).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlanNode {
    pub operator: String,
    pub logical_op: Option<String>,
    pub cost: Option<f64>,
    pub rows: Option<f64>,
    pub node_id: Option<String>,
    pub parallel: Option<bool>,
    pub children: Vec<PlanNode>,
}

/// Parse one ShowPlan XML document into its root plan nodes.
///
/// Errors (mapped to the string the command layer returns):
/// - malformed XML (quick-xml parse error);
/// - an unbalanced `RelOp` (an `</RelOp>` with no open `<RelOp>`);
/// - no `RelOp` at all — e.g. an error response that is not a plan.
pub fn parse_plan_xml(xml: &str) -> Result<Vec<PlanNode>, String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;

    let mut reader = Reader::from_reader(xml.as_bytes());
    let mut stack: Vec<PlanNode> = Vec::new();
    let mut roots: Vec<PlanNode> = Vec::new();
    loop {
        let event = reader
            .read_event()
            .map_err(|e| format!("malformed plan XML: {e}"))?;
        match &event {
            Event::Start(start) | Event::Empty(start) => {
                if start.local_name().as_ref() != "RelOp" {
                    continue;
                }
                let node = relop_node(start);
                if matches!(event, Event::Empty(_)) {
                    // Self-closing: a complete leaf — attach immediately.
                    match stack.last_mut() {
                        Some(parent) => parent.children.push(node),
                        None => roots.push(node),
                    }
                } else {
                    stack.push(node);
                }
            }
            Event::End(end) => {
                if end.name().as_ref() != "RelOp" {
                    continue;
                }
                match stack.pop() {
                    Some(node) => match stack.last_mut() {
                        Some(parent) => parent.children.push(node),
                        None => roots.push(node),
                    },
                    None => return Err("malformed plan XML: unmatched </RelOp>".into()),
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    // quick-xml rejects most truncation itself; this catches the one case it
    // cannot see (a `<RelOp>` left open when the input ends).
    if !stack.is_empty() {
        return Err(format!(
            "malformed plan XML: {} unclosed <RelOp> element(s)",
            stack.len()
        ));
    }
    if roots.is_empty() {
        return Err("the server returned no execution plan for this statement".into());
    }
    Ok(roots)
}

/// Build a [`PlanNode`] from one `<RelOp>` element's attributes. Unknown
/// attributes are ignored; missing ones stay `None` (the UI hides them).
fn relop_node(start: &quick_xml::events::BytesStart<'_>) -> PlanNode {
    let mut physical: Option<String> = None;
    let mut logical: Option<String> = None;
    let mut cost: Option<f64> = None;
    let mut rows: Option<f64> = None;
    let mut node_id: Option<String> = None;
    let mut parallel: Option<bool> = None;
    for attr in start.attributes() {
        let Ok(attr) = attr else { continue };
        match attr.key.as_ref() {
            "PhysicalOp" => physical = attr_text(&attr),
            "LogicalOp" => logical = attr_text(&attr),
            "EstimateRows" => rows = attr.value.as_ref().trim().parse().ok(),
            "TotalSubtreeCost" => cost = attr.value.as_ref().trim().parse().ok(),
            "NodeId" => node_id = attr_text(&attr),
            "Parallel" => parallel = match attr.value.as_ref().trim() {
                "1" => Some(true),
                "0" => Some(false),
                _ => None,
            },
            _ => {}
        }
    }
    PlanNode {
        operator: physical
            .or_else(|| logical.clone())
            .unwrap_or_else(|| "(unknown)".to_owned()),
        logical_op: logical,
        cost,
        rows,
        node_id,
        parallel,
        children: Vec::new(),
    }
}

/// Attribute value with XML entities decoded (falls back to the raw text
/// when decoding fails — a broken entity must not kill the whole plan).
/// `Implicit1_0`: SHOWPLAN_XML carries no XML declaration, so 1.0 rules
/// (predefined entities only) apply — the same assumption the deprecated
/// `unescape_value` baked in.
fn attr_text(attr: &quick_xml::events::attributes::Attribute<'_>) -> Option<String> {
    match attr.normalized_value(quick_xml::XmlVersion::Implicit1_0) {
        Ok(v) => Some(v.into_owned()),
        Err(_) => Some(attr.value.as_ref().to_owned()),
    }
}

/// Collect plan roots from the RowSets a SHOWPLAN_XML session returned for
/// one batch. Every statement's plan arrives as its own single-column result
/// set; cells that are not plan XML (empty row sets, message columns) are
/// skipped. Parse errors of individual documents propagate — a corrupt plan
/// is a real failure, not something to hide.
pub fn plan_roots_from_rowsets(sets: &[RowSet]) -> Result<Vec<PlanNode>, String> {
    let mut roots = Vec::new();
    for set in sets {
        for row in &set.rows {
            for cell in row {
                let serde_json::Value::String(text) = cell else {
                    continue;
                };
                if !text.contains("ShowPlanXML") {
                    continue;
                }
                roots.extend(parse_plan_xml(text)?);
            }
        }
    }
    Ok(roots)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::types::{ColumnMeta, RowSet};

    /// A faithful miniature of what SQL Server emits: two sibling
    /// `<StmtSimple>` plans, the first with a nested child and a
    /// self-closing grandchild, entities in an attribute.
    const SAMPLE: &str = r#"<ShowPlanXML Version="1.5" Build="16.0">
  <BatchSequence><Batch><Statements>
    <StmtSimple StatementId="1">
      <QueryPlan CachedSize="100">
        <RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join"
               EstimateRows="996" TotalSubtreeCost="0.0033649" Parallel="1">
          <Object Value="(T1)"/>
          <RelOp NodeId="1" PhysicalOp="Clustered Index Scan"
                 LogicalOp="Clustered Index Scan" EstimateRows="996"
                 TotalSubtreeCost="0.003185" Parallel="0"/>
          <RelOp NodeId="2" PhysicalOp="Key Lookup" LogicalOp="Key Lookup"
                 EstimateRows="1" TotalSubtreeCost="0.0001"/>
        </RelOp>
      </QueryPlan>
    </StmtSimple>
    <StmtSimple StatementId="2">
      <QueryPlan CachedSize="100">
        <RelOp NodeId="0" PhysicalOp="Compute Scalar"
               LogicalOp="Compute Scalar" EstimateRows="55.5"
               TotalSubtreeCost="1.25e-3"/>
      </QueryPlan>
    </StmtSimple>
  </Statements></Batch></BatchSequence>
</ShowPlanXML>"#;

    #[test]
    fn parses_nested_operators_into_a_forest() {
        let roots = parse_plan_xml(SAMPLE).expect("sample must parse");
        assert_eq!(roots.len(), 2, "one root per StmtSimple plan");

        let root = &roots[0];
        assert_eq!(root.operator, "Nested Loops");
        assert_eq!(root.logical_op.as_deref(), Some("Inner Join"));
        assert_eq!(root.cost, Some(0.0033649));
        assert_eq!(root.rows, Some(996.0));
        assert_eq!(root.node_id.as_deref(), Some("0"));
        assert_eq!(root.parallel, Some(true));
        assert_eq!(root.children.len(), 2);
        assert_eq!(root.children[0].operator, "Clustered Index Scan");
        assert_eq!(root.children[0].parallel, Some(false));
        assert_eq!(root.children[1].operator, "Key Lookup");
        assert!(root.children[1].children.is_empty());

        // Second statement: a lone root, no children.
        assert_eq!(roots[1].operator, "Compute Scalar");
        assert_eq!(roots[1].rows, Some(55.5));
        assert_eq!(roots[1].cost, Some(1.25e-3));
        assert!(roots[1].children.is_empty());
    }

    #[test]
    fn missing_attributes_stay_none_and_operator_falls_back() {
        // No PhysicalOp -> LogicalOp is the operator; no cost/rows/node id.
        let xml = r#"<ShowPlanXML><RelOp LogicalOp="Always"/>
            <RelOp/></ShowPlanXML>"#;
        let roots = parse_plan_xml(xml).expect("parses");
        assert_eq!(roots[0].operator, "Always");
        assert_eq!(roots[0].logical_op.as_deref(), Some("Always"));
        assert_eq!(roots[0].cost, None);
        assert_eq!(roots[0].rows, None);
        assert_eq!(roots[0].node_id, None);
        assert_eq!(roots[0].parallel, None);
        // Neither attribute at all -> placeholder, never an empty label.
        assert_eq!(roots[1].operator, "(unknown)");
        assert_eq!(roots[1].logical_op, None);
    }

    #[test]
    fn entities_in_attributes_are_decoded() {
        let xml = r#"<ShowPlanXML><RelOp PhysicalOp="Nested Loops&amp;More"
            LogicalOp="A&#45;B"/></ShowPlanXML>"#;
        let roots = parse_plan_xml(xml).expect("parses");
        assert_eq!(roots[0].operator, "Nested Loops&More");
        assert_eq!(roots[0].logical_op.as_deref(), Some("A-B"));
    }

    #[test]
    fn malformed_xml_is_an_error() {
        let err = parse_plan_xml("<ShowPlanXML><RelOp ").unwrap_err();
        assert!(err.contains("malformed plan XML"), "{err}");
        // Unclosed RelOp: quick-xml may accept the truncation, the balance
        // check must catch it.
        let err = parse_plan_xml("<ShowPlanXML><RelOp NodeId=\"0\"/></ShowPlanXML><RelOp>")
            .unwrap_err();
        assert!(err.contains("malformed plan XML"), "{err}");
        // Closing tag without an opening one.
        let err = parse_plan_xml("<RelOp NodeId=\"0\"/></RelOp>").unwrap_err();
        assert!(err.contains("malformed plan XML"), "{err}");
    }

    #[test]
    fn xml_without_relop_is_an_error() {
        let err = parse_plan_xml("<ShowPlanXML Version=\"1.5\"/>").unwrap_err();
        assert!(err.contains("no execution plan"), "{err}");
    }

    #[test]
    fn rowset_extraction_picks_only_plan_cells() {
        // One plan document + one non-plan cell (message text) + an empty
        // row set: only the XML cell contributes.
        let sets = vec![
            RowSet {
                columns: vec![ColumnMeta {
                    name: "ShowPlan".into(),
                    type_tag: "NVarChar".into(),
                }],
                rows: vec![vec![serde_json::json!(SAMPLE)]],
            },
            RowSet {
                columns: Vec::new(),
                rows: vec![vec![serde_json::json!("some message")]],
            },
            RowSet {
                columns: Vec::new(),
                rows: vec![],
            },
        ];
        let roots = plan_roots_from_rowsets(&sets).expect("extracts");
        assert_eq!(roots.len(), 2, "one root per StmtSimple in the sample");
        assert_eq!(roots[0].operator, "Nested Loops");

        // No XML anywhere -> empty forest (the command turns that into an
        // error; the extractor stays honest).
        assert!(plan_roots_from_rowsets(&sets[1..]).expect("empty").is_empty());

        // A corrupt plan document propagates its error.
        let bad = vec![RowSet {
            columns: Vec::new(),
            rows: vec![vec![serde_json::json!("<ShowPlanXML><RelOp")]],
        }];
        assert!(plan_roots_from_rowsets(&bad).is_err());
    }

    #[test]
    fn wire_shape_is_snake_case_and_serializable() {
        // Pins the JSON contract src/api.ts mirrors: snake_case field names,
        // explicit nulls for missing estimates.
        let node = PlanNode {
            operator: "Nested Loops".into(),
            logical_op: Some("Inner Join".into()),
            cost: Some(1.5),
            rows: Some(10.0),
            node_id: Some("0".into()),
            parallel: Some(true),
            children: vec![],
        };
        let json = serde_json::to_string(&node).expect("serialize");
        for needle in [
            r#""logical_op":"Inner Join""#,
            r#""node_id":"0""#,
            r#""parallel":true"#,
            r#""children":[]"#,
        ] {
            assert!(json.contains(needle), "missing {needle} in {json}");
        }
        let back: PlanNode = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, node);
    }
}