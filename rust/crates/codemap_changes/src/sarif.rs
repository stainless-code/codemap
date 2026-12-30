//! A report in the format SARIF, as far as a comment needs it.
//! <https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html>

use codemap_text::js;
use indexmap::IndexMap;
use rustc_hash::FxHashMap;
use serde::Deserialize;

use crate::comment::{Parts, code, first_rows};
use crate::gate;
use crate::pr_comment::Section;

const GATE: &str = "codemap.gate.";

#[derive(Debug, Deserialize)]
pub(crate) struct Document {
    runs: Vec<Run>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    #[serde(default)]
    tool: Tool,
    #[serde(default)]
    invocations: Vec<Invocation>,
    #[serde(default)]
    results: Vec<Finding>,
}

#[derive(Debug, Default, Deserialize)]
struct Tool {
    #[serde(default)]
    driver: Driver,
}

#[derive(Debug, Default, Deserialize)]
struct Driver {
    #[serde(default)]
    rules: Vec<Rule>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    id: String,
    full_description: Option<Text>,
    #[serde(default)]
    properties: Properties,
}

#[derive(Debug, Default, Deserialize)]
struct Properties {
    count: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Invocation {
    #[serde(default)]
    tool_execution_notifications: Vec<Notification>,
    #[serde(default)]
    tool_configuration_notifications: Vec<Notification>,
}

#[derive(Debug, Deserialize)]
struct Notification {
    message: Text,
}

#[derive(Debug, Deserialize)]
struct Text {
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Finding {
    rule_id: String,
    message: Text,
    #[serde(default)]
    locations: Vec<Location>,
    #[serde(default)]
    partial_fingerprints: Fingerprints,
}

#[derive(Debug, Default, Deserialize)]
struct Fingerprints {
    signal_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Location {
    physical_location: PhysicalLocation,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhysicalLocation {
    artifact_location: Artifact,
    #[serde(default)]
    region: Region,
}

#[derive(Debug, Deserialize)]
struct Artifact {
    uri: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Region {
    start_line: Option<u64>,
}

impl Document {
    pub(crate) fn describe(self) -> Section {
        let mut parts: Parts = vec!["## codemap findings".into(), "".into()];
        let invocations = || self.runs.iter().flat_map(|run| &run.invocations);
        let errors: Vec<&Notification> =
            invocations().flat_map(|one| &one.tool_execution_notifications).collect();
        let notices: Vec<&Notification> =
            invocations().flat_map(|one| &one.tool_configuration_notifications).collect();
        for (notes, mark) in [(&errors, "❌ "), (&notices, "")] {
            if !notes.is_empty() {
                let lines =
                    notes.iter().map(|note| format!("- {mark}{}", code(&note.message.text)));
                parts.extend(lines.map(Into::into));
                parts.push("".into());
            }
        }
        let mut by_rule: IndexMap<&str, Vec<&Finding>> = IndexMap::new();
        for finding in self.runs.iter().flat_map(|run| &run.results) {
            by_rule.entry(&finding.rule_id).or_default().push(finding);
        }
        let Some((first, _)) = by_rule.first() else {
            if errors.is_empty() {
                parts.push("✅ No findings.".into());
            }
            let is_empty = errors.is_empty() && notices.is_empty();
            return Section { parts, command: None, is_empty };
        };
        let command = command_of(first);
        let gates: FxHashMap<&str, &Rule> = self
            .runs
            .iter()
            .flat_map(|run| &run.tool.driver.rules)
            .filter(|rule| rule.id.starts_with(GATE))
            .map(|rule| (&*rule.id, rule))
            .collect();
        let count_of = |rule: &str, findings: &[&Finding]| {
            let counted = gates.get(rule).and_then(|rule| rule.properties.count);
            counted.map_or_else(|| findings.len().to_string(), |count| count.to_string())
        };
        let counts: Vec<String> = by_rule
            .iter()
            .map(|(rule, findings)| format!("{}: {}", code(rule), count_of(rule, findings)))
            .collect();
        parts.extend([counts.join(" · ").into(), "".into()]);
        for (rule, findings) in &by_rule {
            let count = count_of(rule, findings);
            parts.extend([format!("### {} ({count})", code(rule)).into(), "".into()]);
            let limit = gates.get(rule).and_then(|rule| rule.full_description.as_ref());
            if let Some(limit) = limit {
                parts.extend([code(&limit.text).into(), "".into()]);
            }
            let end = if findings.len() == 1 { "" } else { "s" };
            parts.extend([
                format!("<details><summary>{} row{end}</summary>", findings.len()).into(),
                "".into(),
                first_rows(findings, |one| one.describe(), command_of(rule).as_deref()),
                "".into(),
                "</details>".into(),
                "".into(),
            ]);
        }
        Section { parts, command, is_empty: false }
    }
}

/// What lists all findings of a rule.
fn command_of(rule: &str) -> Option<String> {
    if rule.starts_with(GATE) {
        return Some(gate::COMMAND.to_owned());
    }
    let recipe = rule.strip_prefix("codemap.")?;
    let is_recipe = recipe != "adhoc" && !recipe.is_empty();
    is_recipe.then(|| format!("codemap query --recipe {recipe} --json"))
}

impl Finding {
    fn describe(&self) -> String {
        let place = self.locations.first().map(|location| {
            let PhysicalLocation { artifact_location, region } = &location.physical_location;
            let path = decode(&artifact_location.uri);
            let line = region.start_line.map_or_else(String::new, |line| format!(":{line}"));
            format!(" — {}", code(&format!("{path}{line}")))
        });
        let signal = self.partial_fingerprints.signal_id.as_deref();
        let signal =
            signal.map(js::trim).filter(|id| !id.is_empty() && self.rule_id.starts_with(GATE));
        let signal = signal.map_or_else(String::new, |id| format!(" {}", code(id)));
        format!("{}{}{signal}", code(&self.message.text), place.unwrap_or_default())
    }
}

/// `decodeURIComponent`: an address that isn't one stays as it is.
fn decode(uri: &str) -> String {
    let mut bytes = Vec::with_capacity(uri.len());
    let mut rest = uri.as_bytes();
    while let [first, after @ ..] = rest {
        if *first != b'%' {
            bytes.push(*first);
            rest = after;
            continue;
        }
        let digits = after.get(..2).and_then(|digits| std::str::from_utf8(digits).ok());
        let is_hex = |digits: &&str| digits.bytes().all(|digit| digit.is_ascii_hexdigit());
        let byte = digits.filter(is_hex).and_then(|digits| u8::from_str_radix(digits, 16).ok());
        let Some(byte) = byte else { return uri.to_owned() };
        bytes.push(byte);
        rest = &after[2..];
    }
    String::from_utf8(bytes).unwrap_or_else(|_| uri.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_that_is_none_stays() {
        for (uri, path) in [
            ("src/a%20b.ts", "src/a b.ts"),
            ("src/caf%C3%A9.ts", "src/café.ts"),
            ("src/100%.ts", "src/100%.ts"),
            ("a%+1", "a%+1"),
            ("%FF", "%FF"),
        ] {
            assert_eq!(decode(uri), path);
        }
    }
}
