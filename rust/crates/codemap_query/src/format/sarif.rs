//! SARIF 2.1.0, for code scanning.

use std::fmt::Write;

use codemap_answers::Row;
use codemap_recipes::Recipe;
use codemap_text::js;
use serde_json::{Value, json};

use super::message::message;
use super::{Gate, above_zero, place, text};

const SCHEMA: &str =
    "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/Schemata/sarif-schema-2.1.0.json";

pub fn sarif(rows: &[Row], recipe: Option<&Recipe>) -> String {
    let id = recipe.map_or("adhoc", |recipe| &recipe.id);
    let rule_id = format!("codemap.{id}");
    let about = recipe.map_or("Ad-hoc SQL query", Recipe::title);
    let mut rule = json!({
        "id": rule_id,
        "name": id,
        "shortDescription": { "text": about },
        "defaultConfiguration": { "level": "note" },
    });
    let body = recipe.and_then(|recipe| recipe.body.as_deref());
    if let Some(body) = body.filter(|body| !body.is_empty()) {
        rule["fullDescription"] = json!({ "text": body });
    }
    let results = rows.iter().filter_map(|row| {
        Some(json!({
            "ruleId": rule_id,
            "level": "note",
            "message": { "text": message(row, false) },
            "locations": locations(row, place(row)?),
        }))
    });
    document(&[rule], results.collect(), &[], &[])
}

/// `errors` are gates that couldn't run.
pub fn gate_sarif(gates: &[Gate], notices: &[String], errors: &[String]) -> String {
    let rules: Vec<Value> = gates
        .iter()
        .map(|gate| {
            let Gate { name, level, count, max, .. } = gate;
            json!({
                "id": format!("codemap.gate.{name}"),
                "name": name,
                "shortDescription": { "text": name },
                "fullDescription": { "text": gate.result() },
                "properties": { "count": count, "max": max },
                "defaultConfiguration": { "level": level },
            })
        })
        .collect();
    let results = gates.iter().flat_map(|gate| {
        gate.rows.iter().map(|row| {
            let Gate { name, level, .. } = gate;
            let mut result = json!({
                "ruleId": format!("codemap.gate.{name}"),
                "level": level,
                "message": { "text": format!("{name}: {}", message(row, true)) },
            });
            let names = ["signal_id", "evidence_hash"];
            let fingerprints: Row = names
                .iter()
                .filter_map(|name| Some(((*name).to_owned(), text(row, name)?.into())))
                .collect();
            if !fingerprints.is_empty() {
                result["partialFingerprints"] = fingerprints.into();
            }
            if let Some(path) = place(row) {
                result["locations"] = locations(row, path);
            }
            result
        })
    });
    document(&rules, results.collect(), notices, errors)
}

fn locations(row: &Row, path: &str) -> Value {
    let mut place = json!({ "artifactLocation": { "uri": uri(path) } });
    for (name, column) in [("startLine", "line_start"), ("endLine", "line_end")] {
        if let Some(line) = above_zero(row, column) {
            place["region"][name] = line.clone();
        }
    }
    json!([{ "physicalLocation": place }])
}

/// `encodeURIComponent` for each part of the path.
fn uri(path: &str) -> String {
    let mut uri = String::new();
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()/".contains(&byte) {
            uri.push(char::from(byte));
        } else {
            write!(uri, "%{byte:02X}").expect("a text takes everything");
        }
    }
    uri
}

fn document(rules: &[Value], results: Value, notices: &[String], errors: &[String]) -> String {
    let mut run = json!({
        "tool": {
            "driver": {
                "name": "codemap",
                "informationUri": "https://github.com/stainless-code/codemap",
                "version": env!("CARGO_PKG_VERSION"),
                "rules": rules,
            },
        },
    });
    if !(notices.is_empty() && errors.is_empty()) {
        let texts = |level: &str, texts: &[String]| -> Value {
            texts
                .iter()
                .map(|text| json!({ "level": level, "message": { "text": text } }))
                .collect()
        };
        let mut invocation = json!({ "executionSuccessful": errors.is_empty() });
        if !errors.is_empty() {
            invocation["toolExecutionNotifications"] = texts("error", errors);
        }
        if !notices.is_empty() {
            invocation["toolConfigurationNotifications"] = texts("note", notices);
        }
        run["invocations"] = json!([invocation]);
    }
    run["results"] = results;
    js::stringify_pretty(&json!({ "$schema": SCHEMA, "version": "2.1.0", "runs": [run] }))
}
