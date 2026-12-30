mod parse;
mod rows;
mod scan;
mod value;

use std::sync::LazyLock;

use regex::Regex;

use codemap_text::js;
use rustc_hash::{FxHashMap, FxHashSet};
use scan::{ImportName, LineStarts};

pub use rows::{CssClass, CssImport, CssKeyframes, CssVariable, Stylesheet};

/// The parser goes one call deeper with each bracket. In 128 MB of stack there is
/// room for a few more than this.
const MAX_DEPTH: usize = 4000;

/// Whether [`extract`] could need more stack than there is, which would end the
/// whole process.
pub fn is_too_deep(source: &str) -> bool {
    let is_deep = |text: &str| scan::depth_of(text) > MAX_DEPTH;
    // Mostly, the first look is enough. Brackets in comments and strings aren't
    // deep.
    is_deep(source) && is_deep(&scan::blank_comments_strings_and_urls(source))
}

/// Not for a stylesheet that [`is_too_deep`].
pub fn extract(source: &str, path: &str) -> Stylesheet {
    let lines = LineStarts::of(source);
    let is_module = path.ends_with(".module.css");
    let clean = scan::blank_comments_strings_and_urls(source);

    let mut reader = parse::Reader::new(is_module, &lines, &clean, source);
    if !reader.read(source) {
        read_by_pattern(source, is_module, &mut reader);
    }
    let parse::Found { mut sheet, seen: _, import_places, import_lines } = reader.finish();

    add_missed_imports(source, &clean, &lines, import_places, import_lines, &mut sheet);
    sheet
}

/// The name in an `@import`, for those who change it.
#[derive(Debug, PartialEq, Eq)]
pub struct ImportPlace<'a> {
    /// The line of the statement, as in the index.
    pub line: u32,
    /// As in the index.
    pub name: String,
    /// The bytes of the name in the text, without quotes.
    pub start: usize,
    /// As it stands there.
    pub written: &'a str,
    /// `url(a.css)` has none, and then some characters need a `\\`.
    pub is_quoted: bool,
}

pub fn import_places(source: &str) -> Vec<ImportPlace<'_>> {
    let lines = LineStarts::of(source);
    let clean = scan::blank_comments_strings_and_urls(source);
    let names = scan::import_names(source, &clean).into_iter();
    names
        .map(|ImportName { statement, start, escaped, is_quoted }| ImportPlace {
            line: lines.line_at(statement),
            name: js::trim(&scan::unescape(escaped)).to_owned(),
            start,
            written: escaped,
            is_quoted,
        })
        .collect()
}

/// The parser drops some imports, for example those after another rule.
fn add_missed_imports(
    source: &str,
    clean: &str,
    lines: &LineStarts,
    mut places: FxHashSet<usize>,
    mut by_line: FxHashMap<(u32, String), u32>,
    sheet: &mut Stylesheet,
) {
    let mut is_known = |line: u32, name: &str| match by_line.get_mut(&(line, name.to_owned())) {
        Some(count) if *count > 0 => {
            *count -= 1;
            true
        }
        _ => false,
    };
    for ImportName { statement, escaped, .. } in scan::import_names(source, clean) {
        let line = lines.line_at(statement);
        let name = scan::unescape(escaped);
        let by_name = is_known(line, &name);
        if places.remove(&statement) || by_name {
            continue;
        }
        push_import(&mut sheet.imports, &name, line);
    }
}

fn push_import(imports: &mut Vec<CssImport>, name: &str, line_number: u32) {
    let name = js::trim(name);
    if !name.is_empty() {
        imports.push(CssImport { source: name.to_owned(), line_number });
    }
}

static VARIABLE: LazyLock<Regex> = LazyLock::new(|| pattern(r"^S*(--[0-9A-Za-z_-]+)S*:S*(D+?)S*;"));
static CLASS: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.([a-zA-Z_][0-9A-Za-z_-]*)"));
static KEYFRAMES: LazyLock<Regex> = LazyLock::new(|| pattern(r"@keyframesS+([0-9A-Za-z_-]+)"));

/// `S` and `D` stand for `\s` and `.` of JavaScript.
fn pattern(text: &str) -> Regex {
    let text = text
        .replace(
            'S',
            r"[\t\n\x0b\x0c\r \xa0\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]",
        )
        .replace('D', r"[^\n\r\x{2028}\x{2029}]");
    Regex::new(&text).expect("a valid pattern")
}

/// For a file that the parser gives up on.
fn read_by_pattern(source: &str, is_module: bool, reader: &mut parse::Reader) {
    let lines: Vec<&str> = scan::split_lines(source);
    let found = reader.found();
    for (line, text) in (1..).zip(&lines) {
        if let Some(variable) = VARIABLE.captures(text) {
            found.sheet.variables.push(CssVariable {
                name: variable[1].to_owned(),
                value: Some(variable[2].to_owned()),
                scope: "unknown",
                line_number: line,
            });
        }
        for class in CLASS.captures_iter(text) {
            if found.seen.insert(class[1].to_owned()) {
                found.sheet.classes.push(CssClass {
                    name: class[1].to_owned(),
                    is_module,
                    line_number: line,
                });
            }
        }
        if let Some(keyframes) = KEYFRAMES.captures(text) {
            found
                .sheet
                .keyframes
                .push(CssKeyframes { name: keyframes[1].to_owned(), line_number: line });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_deep_from_long() {
        let is_deep = |part: &str| is_too_deep(&part.repeat(MAX_DEPTH + 1));
        for part in [
            "@media x {\n",
            "a { b: c(; }\n",
            "([{ ] } )",
            "a:not(",
            "url( 'a' (",
            "\"\n(",
            "/**/(",
            "\\\\(",
        ] {
            assert!(is_deep(part), "{part}");
        }
        for part in [
            "a:not(.b) { c: d(e) }\n",
            "/* it's ((( */\n",
            "a { b: '(((' }\n",
            "a { b: \"{\\\"{\" }\n",
            "a { b: url(data:image/svg+xml,[[{) }\n",
            ".a\\( { b: c }\n",
        ] {
            assert!(!is_deep(part), "{part}");
        }
    }
}
