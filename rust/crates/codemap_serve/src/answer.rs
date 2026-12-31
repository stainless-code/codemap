use codemap_index::Freshness;
use codemap_project::Refusal;
use codemap_query::LeftOut;
use codemap_text::js;
use serde_json::Value;

use crate::index::Open;

pub(crate) const JSON: &str = "application/json; charset=utf-8";
pub(crate) const PLAIN: &str = "text/plain; charset=utf-8";
pub(crate) const SARIF: &str = "application/sarif+json";

/// What a tool found.
#[derive(Debug)]
pub(crate) struct Answer {
    pub(crate) body: Body,
    pub(crate) notes: Notes,
    /// How its index stands to the files, if it has one
    pub(crate) freshness: Option<Freshness>,
    /// Whether that says more than that all is well.
    pub(crate) has_news: bool,
}

#[derive(Debug)]
pub(crate) enum Body {
    /// An object, a list or a plain value, written as `JSON.stringify` does
    Json(String),
    /// An object that says itself how its index stands to the files
    Whole(String),
    Text {
        text: String,
        content_type: &'static str,
    },
}

/// What belongs to an answer, but not into its rows.
#[derive(Debug, Default)]
pub(crate) struct Notes {
    /// In words, before the answer
    pub(crate) intro: Option<String>,
    /// About the files that an answer about calls or imports rests on
    pub(crate) graph_warning: Option<String>,
    pub(crate) warning: Option<String>,
    /// What to do with a row
    pub(crate) actions: Option<Value>,
    /// What isn't in the rows, because something may use it
    pub(crate) left_out: Option<LeftOut>,
    pub(crate) affected_summary: Option<Value>,
    /// The one that it is about, if that isn't the server's own
    pub(crate) worktree: Option<String>,
}

/// Why there is no answer.
#[derive(Clone, Debug)]
pub(crate) struct Failure {
    pub(crate) status: u16,
    pub(crate) message: String,
}

impl Answer {
    pub(crate) fn json(json: String) -> Self {
        Self { body: Body::Json(json), notes: Notes::default(), freshness: None, has_news: false }
    }

    pub(crate) fn text(text: String, content_type: &'static str) -> Self {
        Self { body: Body::Text { text, content_type }, ..Self::json(String::new()) }
    }

    /// The index that it comes from.
    pub(crate) fn with(self, Open { freshness, has_news, .. }: Open) -> Self {
        Self { freshness: Some(freshness), has_news, ..self }
    }
}

/// An object with one more member. It gives nothing for a list.
pub(crate) fn with_member(object: &str, name: &str, value: &str) -> Option<String> {
    let start = object.strip_prefix('{')?.strip_suffix('}')?;
    let comma = if start.is_empty() { "" } else { "," };
    Some(format!("{{{start}{comma}\"{name}\":{value}}}"))
}

/// The headers that say how the index stands to the files.
pub(crate) fn freshness_headers(freshness: &Freshness) -> Vec<(&'static str, String)> {
    let values = serde_json::to_value(freshness).expect("plain values");
    let is_set = |name: &str| (values[name] == true).to_string();
    let mut headers = vec![
        ("X-Codemap-Pending-Sync", is_set("pending_sync")),
        ("X-Codemap-Commit-Drift", is_set("commit_drift")),
    ];
    headers
        .extend(freshness.warning.as_deref().map(|text| ("X-Codemap-Warning", header_value(text))));
    headers.extend(
        freshness.auto_indexed.as_ref().map(|run| ("X-Codemap-Auto-Indexed", js::stringify(run))),
    );
    headers
}

impl Failure {
    pub(crate) fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }

    pub(crate) fn cancelled() -> Self {
        Self::new(500, "The call was cancelled.")
    }
}

/// The question or the settings can't be used as they are.
impl From<Refusal> for Failure {
    fn from(Refusal(reason): Refusal) -> Self {
        Self::new(400, reason)
    }
}

/// Node's client refuses an answer with more than 16 KiB of headers.
const ACTIONS_MAX: usize = 8 * 1024;
const SUMMARY_MAX: usize = 4 * 1024;

impl Notes {
    /// The blocks behind the answer over MCP.
    pub(crate) fn blocks(&self) -> Vec<String> {
        let json = |value: &Value| js::stringify(value);
        let blocks = [
            ("graph_warning", self.graph_warning.clone()),
            ("warning", self.warning.clone()),
            ("actions", self.actions.as_ref().map(json)),
            ("left-out", self.left_out.as_ref().map(js::stringify)),
            ("affected_summary", self.affected_summary.as_ref().map(json)),
            ("worktree", self.worktree.clone()),
        ];
        let named = blocks.into_iter().filter_map(|(name, text)| Some((name, text?)));
        named.map(|(name, text)| format!("@codemap/{name}\n{text}")).collect()
    }

    pub(crate) fn headers(&self) -> Vec<(&'static str, String)> {
        let headers = [
            ("X-Codemap-Answer", self.intro.as_deref().map(header_value)),
            ("X-Codemap-Graph-Warning", self.graph_warning.as_deref().map(header_value)),
            ("X-Codemap-Warning", self.warning.as_deref().map(header_value)),
            ("X-Codemap-Affected-Summary", self.affected_summary.as_ref().map(summary_header)),
            ("X-Codemap-Actions", self.actions.as_ref().and_then(actions_header)),
            (
                "X-Codemap-Left-Out",
                self.left_out.as_ref().map(|left| header_value(&js::stringify(left))),
            ),
            ("X-Codemap-Worktree", self.worktree.as_deref().map(header_value)),
        ];
        headers.into_iter().filter_map(|(name, value)| Some((name, value?))).collect()
    }
}

/// As much of the actions as fits.
fn actions_header(actions: &Value) -> Option<String> {
    let with = |keep: fn(&str) -> bool| {
        let mut actions = actions.clone();
        for action in actions.as_array_mut()?.iter_mut().filter_map(Value::as_object_mut) {
            action.retain(|name, _| keep(name));
        }
        Some(actions)
    };
    let choices =
        [Some(actions.clone()), with(|name| name != "description"), with(|name| name == "type")];
    choices
        .into_iter()
        .flatten()
        .map(|actions| header_value(&js::stringify(&actions)))
        .find(|value| value.len() <= ACTIONS_MAX)
}

/// Hundreds of updated packages or changed files are too much for a header.
fn summary_header(summary: &Value) -> String {
    let whole = header_value(&js::stringify(summary));
    if whole.len() <= SUMMARY_MAX {
        return whole;
    }
    let mut summary = summary.clone();
    if let Some(summary) = summary.as_object_mut() {
        summary.shift_remove("package_updates");
        summary.shift_remove("unfollowed_files");
    }
    header_value(&js::stringify(&summary))
}

/// Headers hold ASCII only, so the rest is written as in a URL.
pub(crate) fn header_value(text: &str) -> String {
    let is_plain = |byte: u8| (b' '..=b'~').contains(&byte) && byte != b'%';
    text.bytes()
        .map(
            |byte| {
                if is_plain(byte) { char::from(byte).to_string() } else { format!("%{byte:02X}") }
            },
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_header_is_plain_text() {
        assert_eq!(header_value("100 % – ü\n"), "100 %25 %E2%80%93 %C3%BC%0A");
    }

    #[test]
    fn an_object_takes_one_more_member() {
        assert_eq!(with_member("{}", "a", "1").as_deref(), Some(r#"{"a":1}"#));
        assert_eq!(with_member(r#"{"b":{}}"#, "a", "1").as_deref(), Some(r#"{"b":{},"a":1}"#));
        assert_eq!(with_member("[{}]", "a", "1"), None);
    }

    #[test]
    fn long_actions_lose_their_description_first() {
        let actions = |length: usize| json!([{ "type": "a", "description": "x".repeat(length), "command": "y".repeat(length / 2) }]);
        let header = |length| actions_header(&actions(length));
        assert_eq!(header(1), Some(js::stringify(&actions(1))));
        let short = header(9000).unwrap();
        assert!(short.starts_with(r#"[{"type":"a","command":"yy"#), "{short}");
        assert_eq!(header(20_000).as_deref(), Some(r#"[{"type":"a"}]"#));
    }

    #[test]
    fn a_long_summary_loses_its_packages() {
        let summary = |packages: usize| json!({ "tests": 2, "package_updates": vec!["x"; packages], "warnings": [] });
        assert_eq!(summary_header(&summary(1)), js::stringify(&summary(1)));
        assert_eq!(summary_header(&summary(2000)), r#"{"tests":2,"warnings":[]}"#);
    }

    #[test]
    fn notes_are_blocks_with_a_name() {
        let notes = Notes {
            intro: Some("Two tests".to_owned()),
            warning: Some("Look".to_owned()),
            affected_summary: Some(json!({ "tests": 2 })),
            ..Notes::default()
        };
        let blocks = ["@codemap/warning\nLook", "@codemap/affected_summary\n{\"tests\":2}"];
        assert_eq!(notes.blocks(), blocks);
        assert_eq!(notes.headers()[0], ("X-Codemap-Answer", "Two tests".to_owned()));
    }
}
