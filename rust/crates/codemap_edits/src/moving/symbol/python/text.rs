//! Pieces of text that move, go or come.

use std::ops::Range;

use codemap_python::{ImportStatement, NamePlace, StatementKind};
use codemap_text::js;

use super::super::edits::Edits;
use super::super::pieces::{is_blank, is_first_on_line, line_start};
use super::Code;

/// Longer imports get one name per line, as formatters write them.
const WIDTH: usize = 88;

/// Statements that move together, with their comments.
pub(super) struct Piece {
    pub(super) place: Range<usize>,
    pub(super) statements: Range<usize>,
}

/// `moved` is in order.
pub(super) fn pieces_of(code: &Code, moved: &[usize]) -> Vec<Piece> {
    let mut pieces: Vec<Piece> = Vec::new();
    for &at in moved {
        let place = with_comments(code, at);
        match pieces.last_mut() {
            Some(last)
                if last.statements.end == at
                    && is_blank(&code.text[last.place.end..place.start]) =>
            {
                last.statements.end += 1;
                last.place.end = place.end;
            }
            _ => pieces.push(Piece { place, statements: at..at + 1 }),
        }
    }
    pieces
}

/// From the comments right above it to the one behind it.
pub(super) fn with_comments(code: &Code, at: usize) -> Range<usize> {
    let Range { mut start, mut end } = code.statement(at).place;
    let text = &*code.text;
    if is_first_on_line(text, start) {
        let own = start;
        for comment in code.layout.comments.iter().rev().skip_while(|it| it.end > own) {
            let between = &text[comment.end..start];
            let is_next = is_blank(between) && between.matches('\n').count() == 1;
            if !is_next || !is_first_on_line(text, comment.start) {
                break;
            }
            // The first line of a file is about the file.
            if comment.start == 0 {
                start = code.statement(at).place.start;
                break;
            }
            start = comment.start;
        }
    }
    let behind = code.layout.comments.iter().find(|comment| comment.start >= end);
    if let Some(comment) =
        behind.filter(|it| text[end..it.start].trim_matches([' ', '\t']).is_empty())
    {
        end = comment.end;
    }
    start..end
}

/// Whether nothing else stands on the lines of a statement but a comment.
pub(super) fn is_alone(text: &str, place: &Range<usize>) -> bool {
    let rest = js::trim(text[place.end..].split('\n').next().unwrap_or_default());
    is_first_on_line(text, place.start) && (rest.is_empty() || rest.starts_with('#'))
}

fn lines_of(text: &str, place: &Range<usize>) -> Range<usize> {
    let end = text[place.end..].find('\n').map_or(text.len(), |at| place.end + at + 1);
    line_start(text, place.start)..end
}

/// Takes whole lines away, with the smaller one of the two gaps around them.
pub(super) fn remove_lines(text: &str, place: &Range<usize>, edits: &mut Edits) {
    let Range { mut start, mut end } = lines_of(text, place);
    let is_gap = |line: &&str| is_blank(line);
    let above: usize =
        text[..start].split_inclusive('\n').rev().take_while(is_gap).map(str::len).sum();
    let below: usize = text[end..].split_inclusive('\n').take_while(is_gap).map(str::len).sum();
    let count = |gap: &str| gap.matches('\n').count();
    let is_at_end = is_blank(&text[end..]);
    // At the top of the file, or of a block.
    let is_first = js::trim_end(&text[..start])
        .rsplit('\n')
        .next()
        .is_none_or(|line| line.is_empty() || without_comment(line).ends_with(':'));
    if is_first && !is_at_end {
        end += below;
    } else if is_at_end || count(&text[start - above..start]) <= count(&text[end..end + below]) {
        start -= above;
        if is_at_end {
            end = text.len();
        }
    } else {
        end += below;
    }
    edits.remove(start..end);
}

/// `if a:` in `if a:  # no cover`
fn without_comment(line: &str) -> &str {
    js::trim_end(line.split('#').next().unwrap_or(line))
}

/// Takes names out of an import that keeps others.
pub(super) fn remove_names(import: &ImportStatement, gone: &[usize], edits: &mut Edits) {
    let names = &import.names;
    let mut at = 0;
    while at < names.len() {
        if !gone.contains(&at) {
            at += 1;
            continue;
        }
        let first = at;
        while at < names.len() && gone.contains(&at) {
            at += 1;
        }
        edits.remove(match names.get(at) {
            Some(next) => names[first].whole().start..next.whole().start,
            None => names[first - 1].whole().end..names[at - 1].whole().end,
        });
    }
}

/// `save`, or `save as store`
pub(super) fn shown(name: &str, local: Option<&str>) -> String {
    local.map_or_else(|| name.to_owned(), |local| format!("{name} as {local}"))
}

/// Puts names into an import that is there.
pub(super) fn add_names(
    code: &Code,
    import: &ImportStatement,
    names: &[String],
    edits: &mut Edits,
) {
    let Some(last) = import.names.last().map(NamePlace::whole) else { return };
    let text = &*code.text;
    let list = &text[import.names[0].name.start..last.end];
    if list.contains('\n') || is_first_on_line(text, last.start) {
        let indent = &text[line_start(text, last.start)..last.start];
        let indent = if is_blank(indent) { indent } else { "    " };
        let line_end = line_end_of(text);
        let between = format!(",{line_end}{indent}");
        edits.insert(last.end, format!("{between}{}", names.join(&between)));
        return;
    }
    let statement = code.at(&import.place);
    let start = line_start(text, import.place.start);
    let line = import.place.end - start + names.iter().map(|name| name.len() + 2).sum::<usize>();
    let is_plain = !statement.contains(['(', '\n']);
    if line > WIDTH && is_plain && !text[start..].starts_with([' ', '\t']) {
        let module = import.module.as_ref().map_or("", |module| code.at(module));
        let old = import.names.iter().map(|it| code.at(&it.whole()).to_owned());
        let all: Vec<String> = old.chain(names.iter().cloned()).collect();
        edits.replace(import.place.clone(), from_import(module, &all, line_end_of(text)));
        return;
    }
    edits.insert(last.end, format!(", {}", names.join(", ")));
}

/// `from a import b, c`
pub(super) fn from_import(module: &str, names: &[String], line_end: &str) -> String {
    let line = format!("from {module} import {}", names.join(", "));
    if line.len() <= WIDTH {
        return line;
    }
    let names = names.join(&format!(",{line_end}    "));
    format!("from {module} import ({line_end}    {names},{line_end})")
}

pub(super) fn line_end_of(text: &str) -> &'static str {
    if text.contains("\r\n") { "\r\n" } else { "\n" }
}

/// Which group an import belongs to, as formatters sort them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Group {
    StandardLibrary,
    Installed,
    Own,
}

/// Lines that import something, each with its group.
pub(super) type NewLines = Vec<(Group, String)>;

/// Adds imports to those at the top of the file, each one to its group. `gone` are
/// statements that go. Gives the place of each line.
pub(super) fn add_imports(
    code: &Code,
    lines: &NewLines,
    group_of: impl Fn(&ImportStatement) -> Group,
    gone: &[usize],
    edits: &mut Edits,
) -> Vec<(usize, String)> {
    let line_end = line_end_of(&code.text);
    let last = code.last_import().map_or(0, |last| last + 1);
    let head: Vec<(usize, Group)> = (0..last)
        .filter(|at| code.statement(*at).kind == StatementKind::Import && !gone.contains(at))
        .filter_map(|at| {
            let place = &code.statement(at).place;
            let import = code.layout.imports.iter().find(|import| import.place == *place)?;
            Some((at, group_of(import)))
        })
        .collect();
    let mut added = Vec::new();
    let mut groups: Vec<Group> = lines.iter().map(|(group, _)| *group).collect();
    groups.sort_unstable();
    groups.dedup();
    if head.is_empty() {
        let own = |group: &Group| {
            let own = lines.iter().filter(|(it, _)| it == group).map(|(_, line)| &**line);
            own.collect::<Vec<_>>().join(line_end)
        };
        let all: Vec<String> = groups.iter().map(own).collect();
        let at = add_block(code, &all.join(&line_end.repeat(2)), edits);
        return lines.iter().map(|(_, line)| (at, line.clone())).collect();
    }
    for group in groups {
        let own: Vec<&String> =
            lines.iter().filter(|(it, _)| *it == group).map(|(_, line)| line).collect();
        let text = own.iter().map(|line| line.as_str()).collect::<Vec<_>>().join(line_end);
        let same = head.iter().rev().find(|(_, it)| *it == group);
        let before = same.or_else(|| head.iter().rev().find(|(_, it)| *it < group));
        let at = if let Some((at, it)) = before {
            let end = with_comments(code, *at).end;
            let gap = if *it == group { line_end.to_owned() } else { line_end.repeat(2) };
            edits.insert(end, format!("{gap}{text}"));
            end
        } else {
            let start = with_comments(code, head[0].0).start;
            edits.insert(start, format!("{text}{line_end}{line_end}"));
            start
        };
        added.extend(own.into_iter().map(|line| (at, line.clone())));
    }
    added
}

/// Adds lines behind the imports at the top of the file. Gives their place.
pub(super) fn add_block(code: &Code, block: &str, edits: &mut Edits) -> usize {
    let line_end = line_end_of(&code.text);
    let gap = line_end.repeat(2);
    let head = code.last_import().map_or_else(
        || {
            let head = code.layout.statements.iter().take_while(|it| {
                matches!(it.kind, StatementKind::Docstring | StatementKind::Future)
            });
            head.count().checked_sub(1)
        },
        Some,
    );
    if let Some(last) = head {
        let end = with_comments(code, last).end;
        edits.insert(end, format!("{gap}{block}"));
        return end;
    }
    let is_empty = code.layout.statements.is_empty();
    let start = if is_empty { code.text.len() } else { with_comments(code, 0).start };
    let gap = line_end.repeat(if is_empty { 1 } else { 3 });
    edits.insert(start, format!("{block}{gap}"));
    start
}
