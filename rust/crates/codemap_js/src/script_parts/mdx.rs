use std::iter;

use codemap_text::js;
use oxc::allocator::Allocator;

use super::Part;
use super::html::{comment, jsx_comment};
use crate::depth::with_stack;
use crate::parse::{Lang, parse_as};

pub(super) fn parts(source: &str) -> Vec<Part> {
    let byte_order_mark = if source.starts_with('\u{feff}') { '\u{feff}'.len_utf8() } else { 0 };
    let mut parts = Vec::new();
    add_parts(source, frontmatter(source).unwrap_or(byte_order_mark), &mut parts);
    parts
}

fn add_parts(source: &str, start: usize, parts: &mut Vec<Part>) {
    let mut at = start;
    let mut is_in_paragraph = false;
    while at < source.len() {
        let rest = &source[at..];
        let length = if !is_in_paragraph && starts_code(rest) {
            let text = read_code(rest);
            parts.push(Part { start: at, text: text.to_owned() });
            text.len()
        } else {
            let length = block(rest);
            if let Some((from, to)) = live_code(&rest[..length]) {
                add_parts(&source[..at + to], at + from, parts);
            }
            is_in_paragraph = is_paragraph(&rest[..length]);
            length
        };
        at += length + 1;
        // The character that ends a block is a line break, unless the file is odd.
        while !source.is_char_boundary(at.min(source.len())) {
            at += 1;
        }
    }
}

/// Where the MDX in a fence of Docusaurus begins and ends. It runs, and the fence
/// only hides it from other tools.
/// <https://docusaurus.io/docs/markdown-features/react#markdown-and-jsx-interoperability>
fn live_code(block: &str) -> Option<(usize, usize)> {
    let inside = block.trim_start_matches([' ', '\t']);
    let name = inside.trim_start_matches('`');
    let (first_line, _) = name.split_once('\n')?;
    if name.len() + 3 > inside.len() || first_line.trim_ascii() != "mdx-code-block" {
        return None;
    }
    let start = block.len() - name.len() + first_line.len() + 1;
    let end = block.rfind('\n').filter(|_| block.trim_ascii_end().ends_with("```"));
    Some((start, end.unwrap_or(block.len()).max(start)))
}

/// Its end, if the file starts with one.
fn frontmatter(source: &str) -> Option<usize> {
    let text = source.strip_prefix('\u{feff}').unwrap_or(source);
    let rest = text.strip_prefix("---")?.trim_start_matches([' ', '\t']);
    let inside = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n'))?;
    let lines = inside.match_indices('\n').map(|(at, _)| &inside[at + 1..]);
    let behind = iter::once(inside).chain(lines).find_map(after_rule)?;
    Some(source.len() - behind.len())
}

/// What stands behind a line with `---`.
fn after_rule(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("---")?.trim_start_matches([' ', '\t']);
    let behind = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n'));
    behind.or_else(|| rest.is_empty().then_some(rest))
}

fn starts_code(text: &str) -> bool {
    let behind = text.strip_prefix("import").or_else(|| text.strip_prefix("export"));
    behind.is_some_and(|behind| js::spaces(behind) > 0)
}

/// MDX ends such a block at the first blank line where the code is complete.
/// <https://github.com/micromark/micromark-extension-mdxjs-esm#syntax>
fn read_code(text: &str) -> &str {
    let mut arena = Allocator::new();
    let mut from = 0;
    while let Some((line_break, next)) = blank_line(text, from) {
        let code = &text[..line_break];
        let is_complete =
            with_stack(code, Lang::Jsx, || parse_as(&arena, code, Lang::Jsx).errors.is_empty());
        if is_complete == Some(true) {
            return code;
        }
        arena.reset();
        from = next;
    }
    text
}

/// A line break with a line behind it that has nothing in it, and its end.
fn blank_line(text: &str, from: usize) -> Option<(usize, usize)> {
    text[from..].match_indices('\n').find_map(|(at, _)| {
        let line_break = from + at;
        let rest = text[line_break + 1..].trim_start_matches([' ', '\t']);
        let is_blank = rest.is_empty() || rest.starts_with('\n') || rest.starts_with("\r\n");
        let has_return = text[from..line_break].ends_with('\r');
        is_blank.then(|| (line_break - usize::from(has_return), text.len() - rest.len()))
    })
}

/// The length of a line, a block of code or a comment.
fn block(text: &str) -> usize {
    let line = |text: &str| text.find('\n').unwrap_or(text.len());
    let inside = text.trim_start_matches([' ', '\t']);
    let indent = text.len() - inside.len();
    if let Some(length) = fence(inside) {
        return indent + length;
    }
    match comment(inside).or_else(|| jsx_comment(inside)) {
        Some(length) => indent + length + line(&inside[length..]),
        None => line(text),
    }
}

/// A block of code in Markdown, also in a list or a quote. Without an end it goes
/// to the end of the file.
fn fence(text: &str) -> Option<usize> {
    let mut inside = text;
    while let Some(next) = after_list_marker(inside) {
        inside = next;
    }
    let mark = inside.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let behind = inside.trim_start_matches(mark);
    let run = &inside[..inside.len() - behind.len()];
    let first_line = behind.split('\n').next().unwrap_or_default();
    if run.len() < 3 || (mark == '`' && first_line.contains('`')) {
        return None;
    }
    let end = behind.match_indices('\n').find_map(|(at, _)| {
        let line = behind[at + 1..].trim_start_matches([' ', '\t', '>']);
        let rest = line.strip_prefix(run)?.trim_start_matches(['`', '~']);
        let rest = rest.trim_start_matches([' ', '\t']);
        let after_return = rest.strip_prefix('\r').filter(|rest| ends_line(rest));
        after_return.or_else(|| Some(rest).filter(|rest| ends_line(rest)))
    });
    Some(text.len() - end.map_or(0, str::len))
}

fn ends_line(rest: &str) -> bool {
    rest.is_empty() || rest.starts_with(['\n', '\r', '\u{2028}', '\u{2029}'])
}

fn after_list_marker(text: &str) -> Option<&str> {
    let behind = text.strip_prefix(['-', '*', '+', '>']).or_else(|| {
        let digits = text.trim_start_matches(|c: char| c.is_ascii_digit());
        digits.strip_prefix(['.', ')']).filter(|_| digits.len() < text.len())
    })?;
    let rest = behind.trim_start_matches([' ', '\t']);
    (rest.len() < behind.len()).then_some(rest)
}

/// Code behind a line of text belongs to the text.
fn is_paragraph(block: &str) -> bool {
    let text = &block[js::spaces(block)..];
    let behind_hashes = text.trim_start_matches('#');
    let hashes = text.len() - behind_hashes.len();
    let is_heading = (1..=6).contains(&hashes) && js::spaces(behind_hashes) > 0;
    let is_underline = text.starts_with('=') && js::trim_end(text).bytes().all(|b| b == b'=');
    let is_mark = |c: char| matches!(c, '*' | '_' | '-');
    let is_rule = text.starts_with(is_mark)
        && text.chars().all(|c| is_mark(c) || matches!(c, ' ' | '\t'))
        && text.chars().filter(|c| is_mark(*c)).count() >= 3;
    !(text.is_empty()
        || is_heading
        || is_underline
        || is_rule
        || text.starts_with(['<', '{'])
        || ["```", "~~~", ":::"].into_iter().any(|start| text.starts_with(start)))
}
