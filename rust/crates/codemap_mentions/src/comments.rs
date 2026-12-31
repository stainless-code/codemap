//! Whether a place in a file is a comment.

use std::ops::Range;
use std::sync::LazyLock;

use codemap_js::{Allocator, Source};
use codemap_text::js;
use regex::Regex;

use crate::commands;
use crate::includes::{is_in_front_matter, is_include};
use crate::names::stem_of;

/// How many characters of a line count.
const LONGEST_LINE: usize = 1000;

pub(crate) struct Comments<'a> {
    path: &'a str,
    text: &'a str,
    is_document: bool,
    /// Those at the start of a script. Most files have their names there, and
    /// then nobody has to parse them.
    header: Vec<Range<usize>>,
    header_end: usize,
    all: Option<All>,
}

struct All {
    comments: Vec<Range<usize>>,
    /// Of a script. In other files, each line has to be looked at.
    is_complete: bool,
}

impl<'a> Comments<'a> {
    pub(crate) fn new(path: &'a str, text: &'a str) -> Self {
        let is_code = stem_of(path).len() < path.len();
        let mut header = if is_code { header_comments(text) } else { Vec::new() };
        let header_end = header.last().map_or(0, |last| last.end);
        header.retain(|span| !loads_a_file(content(js::trim(&text[span.clone()]))));
        Self { path, text, is_document: is_document(path), header, header_end, all: None }
    }

    pub(crate) fn has(&mut self, at: usize) -> bool {
        if self.is_document {
            return !(is_import_of_a_page(self.path, self.text, at)
                || is_include(self.text, at)
                || is_in_front_matter(self.text, at)
                || commands::runs(self.text, at, self.path));
        }
        let has = |spans: &[Range<usize>]| spans.iter().any(|span| span.contains(&at));
        if at < self.header_end {
            return has(&self.header);
        }
        let (path, text) = (self.path, self.text);
        let all = self.all.get_or_insert_with(|| All::read(path, text));
        if has(&all.comments) {
            return true;
        }
        let line = &text[..at];
        let line = &line[line.rfind('\n').map_or(0, |end| end + 1)..];
        !all.is_complete && (is_commented_line(line) || has_comment_after_code(line))
    }
}

impl All {
    fn read(path: &str, text: &str) -> Self {
        let arena = Allocator::new();
        if let Some(source) = Source::read(&arena, path, text) {
            return Self { comments: script_comments(&source), is_complete: true };
        }
        if let Some(source) = Source::read_script_parts(&arena, path, text) {
            let mut comments = script_comments(&source);
            comments.extend(between(text, "<!--", "-->"));
            return Self { comments, is_complete: true };
        }
        let ending = path.rsplit('.').next().unwrap_or_default();
        let is_markup = matches!(ending, "htm" | "html" | "xhtm" | "xhtml" | "svg" | "xml");
        let comments = match ending {
            // Docstrings, and other long texts.
            "py" => [between(text, "\"\"\"", "\"\"\""), between(text, "'''", "'''")].concat(),
            _ if is_markup => between(text, "<!--", "-->"),
            _ => block_comments(text),
        };
        Self { comments, is_complete: false }
    }
}

fn is_document(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    let is_ignore_file = name
        .strip_prefix('.')
        .and_then(|name| name.strip_suffix("ignore"))
        .is_some_and(|tool| !tool.is_empty() && tool.bytes().all(js::is_word));
    let ending = name.rsplit_once('.').map_or("", |(_, ending)| ending);
    matches!(ending, "md" | "mdc" | "mdx" | "markdown" | "rst" | "adoc" | "asciidoc" | "txt")
        || name == "codeowners"
        || is_ignore_file
}

/// Docusaurus and VitePress run the imports of a page in Markdown, but not those
/// in an example.
fn is_import_of_a_page(path: &str, text: &str, at: usize) -> bool {
    static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"^ {0,3}import\s+(?:[^"']*\sfrom\s+)?["'][^"']*$"#).expect("a valid pattern")
    });
    let start = text[..at].rfind('\n').map_or(0, |end| end + 1);
    let is_in_example = || {
        let fences =
            text[..start].split('\n').filter(|line| line.trim_ascii_start().starts_with("```"));
        fences.count() % 2 == 1
    };
    path.rsplit_once('.').is_some_and(|(_, ending)| matches!(ending, "md" | "mdx"))
        && IMPORT.is_match(&text[start..at])
        && !is_in_example()
}

fn script_comments(source: &Source) -> Vec<Range<usize>> {
    if source.has_errors {
        return Vec::new();
    }
    let spans = source.program.comments.iter().map(|comment| comment.span);
    let spans = spans.map(|span| span.start as usize..span.end as usize);
    spans.filter(|span| !loads_a_file(content(&source.text[span.clone()]))).collect()
}

/// Without `//` or `/*`.
fn content(comment: &str) -> &str {
    comment.get(2..).unwrap_or_default()
}

/// Some comments are read by a tool: types in JSDoc, `/// <reference`, and the
/// environment of a test.
fn loads_a_file(content: &str) -> bool {
    static LOADS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?s)^\*.*(?:\bimport\(|@import\b|@include(?:Code)?\s)|^/\s*<reference\b|@(?:jest|vitest)-environment\b",
        )
        .expect("a valid pattern")
    });
    LOADS.is_match(content)
}

fn header_comments(text: &str) -> Vec<Range<usize>> {
    let mut comments = Vec::new();
    let mut at = 0;
    loop {
        let rest = &text[at + js::spaces(&text[at..])..];
        let start = text.len() - rest.len();
        let length = if rest.starts_with("//") {
            rest.find('\n').unwrap_or(rest.len())
        } else if let Some(inner) = rest.strip_prefix("/*")
            && let Some(end) = inner.find("*/")
        {
            "/*".len() + end + "*/".len()
        } else {
            return comments;
        };
        comments.push(at..start + length);
        at = start + length;
    }
}

fn between(text: &str, open: &str, close: &str) -> Vec<Range<usize>> {
    let mut spans = Vec::new();
    let mut at = 0;
    while let Some(start) = text[at..].find(open).map(|start| at + start) {
        let inner = start + open.len();
        let Some(end) = text[inner..].find(close) else {
            break;
        };
        at = inner + end + close.len();
        spans.push(start..at);
    }
    spans
}

/// `/* … */` with spaces around its marks. `src/**/*.ts` is no comment.
fn block_comments(text: &str) -> Vec<Range<usize>> {
    let is_free = |span: &Range<usize>| {
        let inner = &text[span.start + "/*".len()..];
        let inner = inner
            .strip_prefix('*')
            .filter(|inner| inner.starts_with(js::is_space))
            .unwrap_or(inner);
        inner.starts_with(js::is_space)
            && (span.start == 0 || text[..span.start].ends_with(js::is_space))
    };
    let mut spans = Vec::new();
    let mut at = 0;
    while let Some(start) = text[at..].find("/*").map(|start| at + start) {
        let end = text[start + 2..].find("*/").map(|end| start + 2 + end + 2);
        match end.map(|end| start..end).filter(is_free) {
            Some(span) => {
                at = span.end;
                spans.push(span);
            }
            None => at = start + 1,
        }
    }
    spans
}

fn is_commented_line(line: &str) -> bool {
    let line = &line[js::spaces(line)..];
    line.starts_with("//") || line.starts_with('#') && !line.starts_with("#!")
}

/// `npm run build # writes dist/a.js`
fn has_comment_after_code(line: &str) -> bool {
    let mut left = line.char_indices().take(LONGEST_LINE);
    while let Some((at, c)) = left.next() {
        if js::is_space(c) {
            let rest = &line[at + c.len_utf8()..];
            let behind = rest.strip_prefix('#').or_else(|| rest.strip_prefix("//"));
            if behind.is_some_and(|behind| behind.starts_with(js::is_space)) {
                return true;
            }
        } else if matches!(c, '"' | '\'' | '`') {
            let mut is_escaped = false;
            let is_closed = left.any(|(_, inner)| {
                let is_end = inner == c && !is_escaped;
                is_escaped = c == '"' && inner == '\\' && !is_escaped;
                is_end
            });
            if !is_closed {
                return false;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn is_comment(path: &str, text: &str, name: &str) -> bool {
        Comments::new(path, text).has(text.find(name).unwrap())
    }

    #[test]
    fn knows_the_comments_of_each_kind_of_file() {
        for (path, text) in [
            ("a.ts", "// see ./x.ts\nexport {}"),
            ("a.ts", "export const a = 1; /* x.ts */"),
            ("a.vue", "<!-- x.ts --><script>\n</script>"),
            ("a.sh", "node a.js # not x.ts"),
            ("a.yml", "# x.ts"),
            ("a.css", "a {} /* x.ts */"),
            ("README.md", "x.ts"),
            (".dockerignore", "x.ts"),
        ] {
            assert!(is_comment(path, text, "x.ts"), "{path}: {text}");
        }
        for (path, text) in [
            ("a.ts", "/** @type {import('./x.ts').X} */\nexport {}"),
            ("a.ts", "/// <reference path=\"x.ts\" />"),
            ("a.ts", "const a = '// x.ts'"),
            ("a.yml", "run: \"a # b\" x.ts"),
            ("a.json", "\"src/**/*.ts\", \"x.ts\", \"b/**/*.ts\""),
            ("a.sh", "#!/usr/bin/env x.ts"),
        ] {
            assert!(!is_comment(path, text, "x.ts"), "{path}: {text}");
        }
    }
}
