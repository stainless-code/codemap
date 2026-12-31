use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use crate::{count, js};

#[derive(Debug, Serialize)]
pub struct Marker {
    pub line_number: u32,
    pub kind: String,
    pub content: String,
    pub column_start: u32,
    pub column_end: u32,
}

#[derive(Debug, Serialize)]
pub struct Suppression {
    pub line_number: u32,
    pub recipe_id: String,
}

/// `\s` of JavaScript, for use inside of a class.
const S: &str =
    r"\t\n\x0b\x0c\r \xa0\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
const S_ON_ONE_LINE: &str =
    r"\t\x0b\x0c\r \xa0\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

static MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?-u:\b)(TODO|FIXME|HACK|NOTE)[{S}:]+(?<text>[^\n\r\x{{2028}}\x{{2029}}]+)"
    ))
    .expect("a valid pattern")
});

/// With somebody's name in brackets, which belongs to the note.
static MARKER_WITH_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?-u:\b)(TODO|FIXME|HACK|NOTE)(?:[{S}:]+|\((?<name>[^()\n\r]+)\)[{S}:]*)(?<text>[^\n\r\x{{2028}}\x{{2029}}]+)"
    ))
    .expect("a valid pattern")
});

static SUPPRESSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?:^|\n)[{S_ON_ONE_LINE}]*(?://|#|--|<!--|/\*+)[{S}]*(codemap-ignore-(next-line|file))[{S}]+([0-9A-Za-z_.\-/:@]+)"
    ))
    .expect("a valid pattern")
});

/// How a language writes its notes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tags {
    /// `TODO: later`
    Plain,
    /// Also `TODO(anna): later`, the custom in Go.
    WithName,
}

pub fn markers(source: &str) -> Vec<Marker> {
    markers_with(source, Tags::Plain)
}

pub fn markers_with(source: &str, tags: Tags) -> Vec<Marker> {
    let mut line = 1;
    let mut line_start = 0;
    let mut seen = 0;
    let pattern = match tags {
        Tags::Plain => &MARKER,
        Tags::WithName => &MARKER_WITH_NAME,
    };
    pattern
        .captures_iter(source)
        .map(|found| {
            let tag = found.get(1).expect("the tag is not optional");
            for (at, _) in source[seen..tag.start()].match_indices('\n') {
                line += 1;
                line_start = seen + at + 1;
            }
            seen = tag.start();
            let column_start = js::utf16_len(&source[line_start..tag.start()]);
            let text = js::trim(&found["text"]);
            Marker {
                line_number: line,
                kind: tag.as_str().to_owned(),
                content: match found.name("name") {
                    Some(name) => format!("{}: {text}", name.as_str()),
                    None => text.to_owned(),
                },
                column_start,
                column_end: column_start + count(tag.len()),
            }
        })
        .collect()
}

pub fn suppressions(source: &str) -> Vec<Suppression> {
    SUPPRESSION
        .captures_iter(source)
        .map(|found| {
            let keyword = found.get(1).expect("the keyword is not optional");
            let line = count(source[..keyword.start()].matches('\n').count()) + 1;
            Suppression {
                line_number: if &found[2] == "file" { 0 } else { line + 1 },
                recipe_id: found[3].to_owned(),
            }
        })
        .collect()
}
