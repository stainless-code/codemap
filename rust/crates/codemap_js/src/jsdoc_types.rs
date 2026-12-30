//! Types of other files in the comments of JavaScript, where TypeScript reads
//! them: `@type {import("./types").Doc}` and `@import { Doc } from "./types"`.

use std::sync::LazyLock;

use codemap_text::js;
use oxc::ast::CommentKind;
use regex::Regex;

use crate::context::Context;
use crate::rows::{DynamicImportRow, SourceKind};

/// A type may go on in the next line, behind a `*`.
static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r#"\bimport_\(_(?:"([^"]+)"|'([^']+)')_\)(?:_\._([\w$]+(?:_\._[\w$]+)*)|_\[_(?:"([^"]+)"|'([^']+)')_\])?"#,
    )
});
static IMPORT_TAG: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r#"^_(?:([\w$]+)_,?_)?(?:\{([^}]*)\}|(\*_as\b)_[\w$]+)?_from_(?:"([^"]+)"|'([^']+)')"#)
});
static BETWEEN: LazyLock<Regex> = LazyLock::new(|| pattern("_"));

/// `_` stands for what may be between two words.
fn pattern(text: &str) -> Regex {
    Regex::new(&text.replace('_', r"[\s*]*")).expect("a valid pattern")
}

struct Found<'t> {
    /// In the comment.
    at: usize,
    module: &'t str,
    taken: String,
}

pub(crate) fn push_types_in_docs(cx: &mut Context<'_>) {
    let is_script = [".js", ".jsx", ".mjs", ".cjs"].iter().any(|ending| cx.path.ends_with(ending));
    if !is_script {
        return;
    }
    for comment in cx.comments {
        let is_block =
            matches!(comment.kind, CommentKind::SingleLineBlock | CommentKind::MultiLineBlock);
        let span = comment.content_span();
        let text = span.source_text(cx.source);
        if !is_block || !text.starts_with('*') || !text.contains("import") {
            continue;
        }
        for Found { at, module, taken } in types_in(text) {
            let place = cx.lines.position(span.start + codemap_text::count(at));
            cx.rows.dynamic_imports.push(DynamicImportRow {
                line_start: place.line,
                column_start: place.column,
                source_kind: SourceKind::Type,
                source_text: module,
                in_async_fn: false,
                scope_local_id: 0,
                returned_to: None,
                type_taken: Some(cx.keep(&taken)),
            });
        }
    }
}

fn types_in(comment: &str) -> Vec<Found<'_>> {
    let mut found = Vec::new();
    for (at, _) in comment.match_indices('@') {
        // Neither `{@link …}` nor `a@b.c`.
        let before = at.checked_sub(1).map(|before| comment.as_bytes()[before]);
        if before.is_some_and(|before| before == b'{' || js::is_word(before)) {
            continue;
        }
        let name = at + 1;
        let length = comment[name..].bytes().take_while(|byte| js::is_word(*byte)).count();
        let rest = name + length;
        match &comment[name..rest] {
            "import" => found.extend(imported_by_tag(comment, name, rest)),
            "example" => {}
            _ => {
                let start = rest + js::spaces(&comment[rest..]);
                let Some(end) = end_of_type(&comment[start..]) else { continue };
                found.extend(imported_by_type(comment, start, start + end));
            }
        }
    }
    found
}

/// Behind the `}` of a text that begins with `{`.
fn end_of_type(text: &str) -> Option<usize> {
    let mut open = 0u32;
    for (at, byte) in text.bytes().enumerate() {
        match byte {
            b'{' => open += 1,
            b'}' => open = open.checked_sub(1)?,
            _ => {}
        }
        if open == 0 {
            return (at > 0).then_some(at + 1);
        }
    }
    None
}

fn imported_by_type(comment: &str, start: usize, end: usize) -> impl Iterator<Item = Found<'_>> {
    IMPORT.captures_iter(&comment[start..end]).filter_map(move |import| {
        let group = |at: usize| import.get(at).map(|group| group.as_str());
        let named = group(3).map(|names| BETWEEN.replace_all(names, "").into_owned());
        let quoted = group(4).or_else(|| group(5)).map(str::to_owned);
        Some(Found {
            at: start + import.get(0)?.start(),
            module: group(1).or_else(|| group(2))?,
            taken: named.or(quoted).unwrap_or_else(|| "*".to_owned()),
        })
    })
}

/// `{ Doc, Item as Other }`, `Main` or `* as all`.
fn imported_by_tag(comment: &str, at: usize, rest: usize) -> Vec<Found<'_>> {
    let Some(import) = IMPORT_TAG.captures(&comment[rest..]) else { return Vec::new() };
    let group = |at: usize| import.get(at).map(|group| group.as_str());
    let Some(module) = group(4).or_else(|| group(5)) else { return Vec::new() };
    let named = group(2).unwrap_or_default().split(',').filter_map(|name| {
        let name = name.trim_start_matches(|c: char| c == '*' || js::is_space(c));
        name.split(js::is_space).next().filter(|name| !name.is_empty())
    });
    let taken = group(1).map(|_| "default").into_iter().chain(group(3).map(|_| "*")).chain(named);
    taken.map(|taken| Found { at, module, taken: taken.to_owned() }).collect()
}
