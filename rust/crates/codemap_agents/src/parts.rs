use std::ops::Range;
use std::path::PathBuf;

use codemap_project::Refusal;
use codemap_project::jsonc::{self, Key};
use codemap_text::js;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// What was new when a part was written, and goes away with it.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Created {
    File,
    Map,
}

/// A piece of a file that belongs to codemap.
#[derive(Debug)]
pub(crate) struct Part {
    pub(crate) file: PathBuf,
    /// Its text when it is up to date
    pub(crate) wanted: String,
    kind: Kind,
}

#[derive(Debug)]
enum Kind {
    WholeFile,
    McpEntry(Value),
    /// Some lines between two markers
    Section,
}

const SERVERS: &str = "mcpServers";
const MCP_ENTRY: [&str; 2] = [SERVERS, "codemap"];

/// Git changes the ends of lines on checkout when `core.autocrlf` is set.
pub(crate) fn hash(part: &str) -> String {
    let digest = Sha256::digest(part.replace("\r\n", "\n"));
    let digits = digest.iter().flat_map(|byte| [byte >> 4, byte & 15]);
    digits.filter_map(|digit| char::from_digit(digit.into(), 16)).collect()
}

pub(crate) fn is_empty(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Object(members)) => members.is_empty(),
        Some(Value::Array(items)) => items.is_empty(),
        _ => false,
    }
}

impl Part {
    pub(crate) fn whole_file(file: PathBuf, wanted: &str) -> Self {
        Self { file, wanted: wanted.to_owned(), kind: Kind::WholeFile }
    }

    pub(crate) fn mcp_entry(file: PathBuf, entry: Value) -> Self {
        Self { file, wanted: js::stringify(&entry), kind: Kind::McpEntry(entry) }
    }

    pub(crate) fn section(file: PathBuf, line: &str) -> Self {
        let Markers { begin, end } = MARKERS;
        Self { file, wanted: format!("{begin}\n{line}\n{end}"), kind: Kind::Section }
    }

    pub(crate) fn find(&self, text: &str) -> Result<Option<String>, Refusal> {
        Ok(match self.kind {
            Kind::WholeFile => Some(text.to_owned()),
            Kind::McpEntry(_) => {
                jsonc::member(text, &MCP_ENTRY)?.map(|entry| js::stringify(&entry))
            }
            Kind::Section => find_section(text, MARKERS).map(str::to_owned),
        })
    }

    /// The file with this part in it.
    pub(crate) fn put(&self, text: Option<&str>) -> Result<(String, Option<Created>), Refusal> {
        let wanted = &self.wanted;
        match (&self.kind, text) {
            (Kind::WholeFile, _) => Ok((wanted.clone(), Some(Created::File))),
            (Kind::McpEntry(entry), None) => Ok((mcp_file(SERVERS, entry), Some(Created::File))),
            (Kind::McpEntry(entry), Some(text)) => {
                let has_map = jsonc::member(text, &[SERVERS])?.is_some();
                let text = jsonc::set_member(text, &MCP_ENTRY, entry)?;
                Ok((text, (!has_map).then_some(Created::Map)))
            }
            (Kind::Section, None) => Ok((format!("{wanted}\n"), Some(Created::File))),
            (Kind::Section, Some(text)) => {
                let end = if text.contains("\r\n") { "\r\n" } else { "\n" };
                let section = wanted.replace('\n', end);
                let text = match range_of_section(text, MARKERS) {
                    Some(old) => format!("{}{section}{}", &text[..old.start], &text[old.end..]),
                    None => format!("{text}{end}{section}{end}"),
                };
                Ok((text, None))
            }
        }
    }

    /// The file without this part. Nothing if the file goes too.
    pub(crate) fn cut(
        &self,
        text: &str,
        created: Option<Created>,
    ) -> Result<Option<String>, Refusal> {
        let is_own_file = created == Some(Created::File);
        match self.kind {
            Kind::WholeFile => Ok(None),
            Kind::McpEntry(_) => {
                let mut rest = jsonc::remove(text, &MCP_ENTRY.map(Key::Name))?;
                if created.is_some() && is_empty(jsonc::member(&rest, &[SERVERS])?.as_ref()) {
                    rest = jsonc::remove(&rest, &[Key::Name(SERVERS)])?;
                }
                let is_left_empty = is_own_file && is_empty(Some(&jsonc::parse(&rest)?));
                Ok((!is_left_empty).then_some(rest))
            }
            Kind::Section => {
                let rest = cut_section(text, MARKERS);
                Ok((!is_own_file || !rest.is_empty()).then_some(rest))
            }
        }
    }
}

/// A new file with nothing but this entry.
pub(crate) fn mcp_file(map: &str, entry: &Value) -> String {
    let servers = Map::from_iter([("codemap".to_owned(), entry.clone())]);
    let file = Map::from_iter([(map.to_owned(), Value::Object(servers))]);
    format!("{}\n", jsonc::pretty(&file, "  "))
}

#[derive(Clone, Copy)]
pub(crate) struct Markers {
    pub(crate) begin: &'static str,
    pub(crate) end: &'static str,
}

const MARKERS: Markers = Markers { begin: "<!-- codemap:begin -->", end: "<!-- codemap:end -->" };

fn range_of_section(text: &str, markers: Markers) -> Option<Range<usize>> {
    let stop = text.find(markers.end)?;
    Some(text[..stop].rfind(markers.begin)?..stop + markers.end.len())
}

pub(crate) fn find_section(text: &str, markers: Markers) -> Option<&str> {
    range_of_section(text, markers).map(|range| &text[range])
}

pub(crate) fn cut_section(text: &str, markers: Markers) -> String {
    let Some(Range { start, end }) = range_of_section(text, markers) else {
        return text.to_owned();
    };
    let (before, after) = (&text[..start], &text[end..]);
    let before =
        before.strip_suffix('\n').map_or(before, |line| line.strip_suffix('\r').unwrap_or(line));
    let after = after.strip_prefix("\r\n").or_else(|| after.strip_prefix('\n')).unwrap_or(after);
    format!("{before}{after}")
}
