//! The text that belongs to a declaration: with the comments right above it, and
//! the one behind it on the same line.

use std::ops::Range;

use codemap_js::oxc::ast::ast::Comment;
use codemap_text::js;

use super::code::Code;

/// Comments about the whole file, which stay at its top.
const FOR_THE_FILE: [&str; 14] = [
    "@license",
    "copyright",
    "spdx-",
    "@file",
    "@packagedocumentation",
    "@module",
    "@ts-nocheck",
    "@ts-check",
    "@jsx",
    "@vitest-environment",
    "@jest-environment",
    "<reference",
    "#region",
    "#endregion",
];

/// Statements that stand next to each other and move together.
pub(super) struct Piece {
    pub(super) statements: Range<usize>,
    pub(super) place: Range<usize>,
}

/// `moved` are places of statements, in order.
pub(super) fn pieces_of(code: &Code, moved: &[usize]) -> Vec<Piece> {
    let mut pieces: Vec<Piece> = Vec::new();
    for &statement in moved {
        let place = place_of(code, statement);
        match pieces.last_mut() {
            Some(last)
                if last.statements.end == statement
                    && is_blank(&code.text()[last.place.end..place.start]) =>
            {
                last.statements.end += 1;
                last.place.end = place.end;
            }
            _ => pieces.push(Piece { statements: statement..statement + 1, place }),
        }
    }
    pieces
}

fn place_of(code: &Code, statement: usize) -> Range<usize> {
    let span = code.statements[statement];
    let start = start_with_comments(code, span.start as usize, statement == 0);
    start..end_with_comment(code, span.end as usize)
}

fn start_with_comments(code: &Code, statement: usize, is_first: bool) -> usize {
    let text = code.text();
    if !is_first_on_line(text, statement) {
        return statement;
    }
    let mut start = statement;
    let above = code.program().comments.iter().rev();
    for comment in above.skip_while(|comment| comment.span.end as usize > statement) {
        let place = comment.span.start as usize..comment.span.end as usize;
        let between = &text[place.end..start];
        let is_next_to_it = is_blank(between) && between.matches('\n').count() <= 1;
        // Documentation belongs to what comes next, however far that is.
        let documents = is_blank(between) && comment.is_jsdoc() && start == statement;
        let is_header =
            is_for_the_file(text, comment) || is_first && !is_next_to_it && place.start == 0;
        if !(is_next_to_it || documents) || is_header || !is_first_on_line(text, place.start) {
            break;
        }
        start = place.start;
    }
    start
}

fn is_for_the_file(text: &str, comment: &Comment) -> bool {
    let words = comment.content_span().source_text(text).to_ascii_lowercase();
    let is_switch = js::trim(&words)
        .strip_prefix("eslint-")
        .is_some_and(|rest| !rest.starts_with("disable-next-line"));
    is_switch || FOR_THE_FILE.iter().any(|word| words.contains(word))
}

/// The top of the file that a new file needs too: how it is checked and compiled,
/// and where it runs.
pub(super) fn settings_of(code: &Code) -> Vec<String> {
    const SETTINGS: [&str; 4] = ["@ts-nocheck", "@ts-check", "@jsx", "<reference"];
    let text = code.text();
    let first = code.statements.first().map_or(text.len(), |first| first.start as usize);
    let comments = code.program().comments.iter().filter(|comment| {
        let words = comment.content_span().source_text(text);
        comment.span.end as usize <= first && SETTINGS.iter().any(|word| words.contains(word))
    });
    let directives = code.program().directives.iter().map(|it| it.span);
    let mut places: Vec<_> = comments.map(|comment| comment.span).chain(directives).collect();
    places.sort_by_key(|span| span.start);
    places.iter().map(|span| span.source_text(text).to_owned()).collect()
}

fn end_with_comment(code: &Code, end: usize) -> usize {
    let text = code.text();
    let line = &text[end..end + text[end..].find('\n').unwrap_or(text.len() - end)];
    let rest = js::trim(line);
    if rest.is_empty() {
        return end;
    }
    let start = end + line.find(rest).unwrap_or(0);
    let is_whole = |comment: &&Comment| {
        comment.span.start as usize == start && comment.span.end as usize == start + rest.len()
    };
    code.program().comments.iter().find(is_whole).map_or(end, |comment| comment.span.end as usize)
}

pub(super) fn is_blank(text: &str) -> bool {
    text.chars().all(js::is_space)
}

pub(super) fn line_start(text: &str, at: usize) -> usize {
    text[..at].rfind('\n').map_or(0, |end| end + 1)
}

pub(super) fn is_first_on_line(text: &str, at: usize) -> bool {
    is_blank(&text[line_start(text, at)..at])
}

/// With the line break, if nothing else is on these lines. What stands behind it
/// takes its place on the line.
pub(super) fn whole_lines(text: &str, place: Range<usize>) -> Range<usize> {
    let rest = &text[place.end..];
    let line = line_break(rest);
    if !is_first_on_line(text, place.start) {
        place
    } else if line > 0 {
        line_start(text, place.start)..place.end + line
    } else {
        let spaces = rest.len() - rest.trim_start_matches([' ', '\t']).len();
        place.start..place.end + spaces
    }
}

/// Lines that go take an empty line along, where there would be two, one at the top
/// of the file, or one at its end.
pub(super) fn with_empty_lines(text: &str, gone: Range<usize>) -> Range<usize> {
    let Range { mut start, mut end } = gone;
    if js::trim(&text[..start]).is_empty() || ends_with_empty_line(&text[..start]) {
        while let blank @ 1.. = empty_line(&text[end..]) {
            end += blank;
        }
    }
    if is_blank(&text[end..]) {
        start = js::trim_end(&text[..start]).len();
        start += line_break(&text[start..]);
    }
    start..end
}

/// With the spaces in front of it. Nothing if something else comes first.
pub(super) fn line_break(text: &str) -> usize {
    let line = text.find('\n').map_or(text.len(), |end| end + 1);
    if is_blank(&text[..line]) { line } else { 0 }
}

fn empty_line(text: &str) -> usize {
    if text.contains('\n') { line_break(text) } else { 0 }
}

fn ends_with_empty_line(text: &str) -> bool {
    let Some(above) = text.strip_suffix('\n') else { return false };
    is_blank(&above[line_start(above, above.len())..])
}
