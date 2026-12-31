//! `//go:embed templates/* "a file.sql"`: files that become a part of the program.

use codemap_facts::DynamicImport;
use codemap_text::LoadPattern;

use crate::text::unquote;
use crate::walk::Walk;

impl Walk<'_> {
    pub(crate) fn add_embedded_files(&mut self) {
        for (start, written) in self.comments.directives("embed") {
            let patterns: Vec<String> = words(written).iter().flat_map(|one| globs(one)).collect();
            if patterns.is_empty() {
                continue;
            }
            let pattern = LoadPattern { patterns, ..LoadPattern::default() };
            let source = serde_json::to_string(&pattern).expect("only texts").into();
            let (at, kind) = (self.lines.position(start), "pattern");
            self.facts.dynamic_imports.push(DynamicImport {
                at,
                source,
                kind,
                in_async: false,
                scope: 0,
            });
        }
    }
}

/// Between spaces, or in quotes.
fn words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut rest = text.trim_ascii_start();
    while let Some(first) = rest.chars().next() {
        let end = if matches!(first, '"' | '`') {
            rest[1..].find(first).map_or(rest.len(), |end| end + 2)
        } else {
            rest.find([' ', '\t']).unwrap_or(rest.len())
        };
        words.push(unquote(&rest[..end]).into_owned());
        rest = rest[end..].trim_ascii_start();
    }
    words
}

/// A folder means all that is in it.
fn globs(pattern: &str) -> [String; 2] {
    let pattern = pattern.strip_prefix("all:").unwrap_or(pattern);
    let mut glob = String::from("./");
    for sign in pattern.chars() {
        // Go only knows `*`, `?`, `[a-z]` and `\`.
        if "(){}!+@|".contains(sign) {
            glob.push('\\');
        }
        glob.push(sign);
    }
    let inside = format!("{glob}/**");
    [glob, inside]
}
