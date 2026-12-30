//! A file with all names of modules in it.

use std::borrow::Cow;
use std::fs;
use std::path::Path;

use codemap_css::{ImportPlace, import_places};
use codemap_js::{Allocator, Lines, Source, has_script_parts};
use codemap_modules::ImportKind;
use codemap_text::hash;

use crate::module_names::{By, ModuleName, names_in_code, names_in_comments};

/// A name in a file, without its tree.
pub(super) struct Name {
    pub(super) text: String,
    pub(super) line: u32,
    pub(super) column: u32,
    /// As it stands there, and in which quotes. Nothing if codemap can't write
    /// there.
    pub(super) written: Option<(String, Quote)>,
    pub(super) by: By,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Quote {
    Mark(char),
    /// `url(a.css)`
    None,
}

pub(super) struct File {
    pub(super) path: String,
    pub(super) hash: String,
    pub(super) is_utf8: bool,
    pub(super) names: Vec<Name>,
}

impl File {
    pub(super) fn read(root: &Path, path: String) -> Option<Self> {
        let bytes = fs::read(root.join(&path)).ok()?;
        let text = String::from_utf8_lossy(&bytes);
        let names = if is_stylesheet(&path) {
            names_in_stylesheet(&text)
        } else {
            let arena = Allocator::default();
            let source = if has_script_parts(&path) {
                Source::read_script_parts(&arena, &path, &text)
            } else {
                Source::read(&arena, &path, &text)
            };
            let source = source?;
            let all = [names_in_code(&arena, &source), names_in_comments(&source)].concat();
            let to_name = |it: &ModuleName| {
                let place = source.lines.position(it.text.map_or(it.start, |text| text.start));
                let written = it.text.map(|span| {
                    let quote = source.text[..span.start as usize].chars().next_back();
                    let quote = quote.map_or(Quote::None, Quote::Mark);
                    (span.source_text(source.text).to_owned(), quote)
                });
                let (line, column) = (place.line, place.column);
                Name { text: it.name.to_owned(), line, column, written, by: it.by }
            };
            all.iter().map(to_name).collect()
        };
        let is_utf8 = matches!(text, Cow::Borrowed(_));
        Some(Self { hash: hash(&text), is_utf8, names, path })
    }
}

fn is_stylesheet(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ending)| ending.eq_ignore_ascii_case("css"))
}

fn names_in_stylesheet(text: &str) -> Vec<Name> {
    let lines = Lines::of(text);
    let to_name = |import: ImportPlace| {
        let place = lines.position(codemap_text::count(import.start));
        let quote = if import.is_quoted {
            text[..import.start].chars().next_back().map_or(Quote::None, Quote::Mark)
        } else {
            Quote::None
        };
        Name {
            text: import.name,
            line: place.line,
            column: place.column,
            written: Some((import.written.to_owned(), quote)),
            by: By::Import(ImportKind::Import),
        }
    };
    import_places(text).into_iter().map(to_name).collect()
}

impl Quote {
    pub(super) fn escape(self, name: &str) -> String {
        let Self::Mark(mark) = self else { return crate::imports::escape(name) };
        let mut escaped = String::with_capacity(name.len());
        for c in name.chars() {
            if c == mark || c == '\\' || (mark == '`' && c == '$') {
                escaped.push('\\');
            }
            escaped.push(c);
        }
        escaped
    }
}
