//! The answer as text, for people and for agents.

use rustc_hash::FxHashSet;

use codemap_text::{count, js};

use super::{Answer, Count, Hit, Request, Section, SectionCount};
use crate::{EnclosingSymbol, EntryAround};

/// How paths and matches stand out in a terminal.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Style {
    #[default]
    Plain,
    Colors,
}

impl Style {
    fn path(self, text: &str) -> String {
        match self {
            Self::Plain => text.to_owned(),
            Self::Colors => format!("\u{1b}[1m{text}\u{1b}[22m"),
        }
    }

    fn found(self, text: &str) -> String {
        match self {
            Self::Plain => text.to_owned(),
            Self::Colors => format!("\u{1b}[1m\u{1b}[31m{text}\u{1b}[39m\u{1b}[22m"),
        }
    }
}

impl Section {
    const fn title(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Tests => "tests",
            Self::Other => "other files",
        }
    }
}

pub fn to_text(answer: &Answer, request: &Request, style: Style) -> String {
    let unparsed: FxHashSet<&str> = answer.unparsed.iter().map(String::as_str).collect();
    let is_asked = |one: &&SectionCount| request.only.is_none_or(|only| only == one.section);
    let (asked, others): (Vec<_>, Vec<_>) = answer.sections.iter().partition(is_asked);
    let mut blocks = asked.iter().map(|section| {
        let title = section.section.title();
        let mut lines = vec![if asked.len() > 1 {
            format!("{title}: {}", lines_in_files(section.count))
        } else {
            title.to_owned()
        }];
        let hits: Vec<_> =
            answer.hits.iter().filter(|hit| hit.section == section.section).collect();
        lines.extend(hit_lines(&hits, &unparsed, style));
        lines.extend(not_shown(section));
        lines.join("\n")
    });
    let head =
        if answer.count.lines == 0 { nothing(answer, request) } else { total(answer, request) };
    let mut parts =
        vec![[Some(head), blocks.next()].into_iter().flatten().collect::<Vec<_>>().join("\n")];
    parts.extend(blocks);
    let mut notes = Vec::new();
    if !others.is_empty() {
        let others: Vec<_> = others
            .iter()
            .map(|one| {
                format!("{} {}", one.section.title(), js::number_with_commas(one.count.lines))
            })
            .collect();
        notes.push(format!("Lines elsewhere: {}.", others.join(", ")));
    }
    notes.extend(left_out(answer));
    notes.extend(callers(&answer.hits));
    if !notes.is_empty() {
        parts.push(notes.join("\n"));
    }
    parts.join("\n\n")
}

/// What the answer doesn't know, in sentences.
pub fn describe_gaps(answer: &Answer) -> Vec<String> {
    let mut gaps = left_out(answer);
    if !answer.unparsed.is_empty() {
        gaps.push(format!(
            "Functions are unknown in {} with a syntax error ({}).",
            js::counted(answer.unparsed.len(), "file"),
            named(&answer.unparsed)
        ));
    }
    for gap in gaps.iter_mut().filter(|gap| !gap.ends_with('.')) {
        gap.push('.');
    }
    gaps
}

const PATHS_NAMED: usize = 3;

fn named(paths: &[String]) -> String {
    let first = paths[..paths.len().min(PATHS_NAMED)].join(", ");
    match paths.len().checked_sub(PATHS_NAMED) {
        Some(more) if more > 0 => format!("{first} and {more} more"),
        _ => first,
    }
}

fn lines_in_files(count: Count) -> String {
    format!("{} in {}", js::counted(count.lines, "line"), js::counted(count.files, "file"))
}

fn wanted(request: &Request) -> String {
    let quote = if request.regex { '/' } else { '"' };
    let texts: Vec<_> = request.texts.iter().map(|text| format!("{quote}{text}{quote}")).collect();
    let only = request.only.map_or_else(String::new, |only| format!(" in {}", only.title()));
    let path = request.in_path.as_ref().map_or_else(String::new, |path| format!(" in {path}"));
    format!("{}{only}{path}", texts.join(" or "))
}

fn rules(request: &Request) -> &'static str {
    match (request.ignore_case, request.whole_word) {
        (true, true) => " (any case, whole word)",
        (true, false) => " (any case)",
        (false, true) => " (whole word)",
        (false, false) => "",
    }
}

fn total(answer: &Answer, request: &Request) -> String {
    let verb = match (request.regex, answer.count.lines == 1) {
        (true, true) => "matches",
        (true, false) => "match",
        (false, true) => "contains",
        (false, false) => "contain",
    };
    let total =
        format!("{} {verb} {}{}.", lines_in_files(answer.count), wanted(request), rules(request));
    if answer.shown == answer.count.lines {
        return total;
    }
    format!("{total} Shown: {}. All: --limit -1. Narrower: --in <folder>.", answer.shown)
}

fn nothing(answer: &Answer, request: &Request) -> String {
    let verb = if request.regex { "matches" } else { "contains" };
    let case = if request.ignore_case { "" } else { ", case-sensitive" };
    let mut sentences = vec![format!(
        "No line {verb} {}{}. Searched {}{case}.",
        wanted(request),
        rules(request),
        js::counted(answer.searched_files, "text file")
    )];
    if let Some(any_case) = answer.any_case {
        sentences.push(format!("In any case (-i): {}.", lines_in_files(any_case)));
    }
    if request.regex && request.texts.iter().any(|text| has_line_break(text)) {
        sentences.push(
            "Each line is searched on its own, so a line break in the expression finds nothing."
                .to_owned(),
        );
    }
    let is_nowhere = answer.sections.is_empty() && answer.left_out.generated.is_empty();
    if is_nowhere && answer.any_case.is_none() && !request.regex {
        let hint = "A text built from parts isn't found as a whole: try a shorter part.";
        sentences.push(hint.to_owned());
    }
    sentences.join("\n")
}

/// `\n`, but not in `[^\n]`, and not the `\\n` of a backslash and an `n`.
fn has_line_break(expression: &str) -> bool {
    let (mut is_escaped, mut is_in_brackets) = (false, false);
    expression.chars().any(|c| {
        let is_break = is_escaped && !is_in_brackets && matches!(c, 'n' | 'r');
        match c {
            '[' if !is_escaped => is_in_brackets = true,
            ']' if !is_escaped => is_in_brackets = false,
            _ => {}
        }
        is_escaped = c == '\\' && !is_escaped;
        is_break
    })
}

fn left_out(answer: &Answer) -> Vec<String> {
    let left_out = &answer.left_out;
    let mut lines = Vec::new();
    if !answer.languages_without_functions.is_empty() {
        let languages = answer.languages_without_functions.join(", ");
        lines.push(format!("Functions are unknown in {languages} files."));
    }
    if !left_out.generated.is_empty() {
        let start = if answer.sections.is_empty() { "Only" } else { "Also" };
        lines.push(format!("{start} in generated files: {}", named(&left_out.generated)));
    }
    let mut not_searched = Vec::new();
    if left_out.binary > 0 {
        not_searched.push(js::counted(left_out.binary, "binary file"));
    }
    for (one, many, paths) in [
        ("repository", "repositories", &left_out.repositories),
        ("link out of the project", "links out of the project", &left_out.links),
        ("pipe", "pipes", &left_out.pipes),
        ("file over 20 MB", "files over 20 MB", &left_out.too_big),
        ("file that can't be read", "files that can't be read", &left_out.unreadable),
        ("file that isn't UTF-8", "files that aren't UTF-8", &left_out.not_utf8),
        (
            "file where the expression takes too long",
            "files where the expression takes too long",
            &left_out.too_slow,
        ),
    ] {
        if !paths.is_empty() {
            let what = if paths.len() == 1 { one } else { many };
            not_searched.push(format!("{} {what} ({})", paths.len(), named(paths)));
        }
    }
    if !not_searched.is_empty() {
        lines.push(format!("Not searched: {}.", not_searched.join(", ")));
    }
    lines
}

/// How to go on, if there is a function to go on with.
fn callers(hits: &[Hit]) -> Option<String> {
    let is_function = |kind: &str| matches!(kind, "function" | "getter" | "method" | "setter");
    let has_function = hits.iter().any(|hit| {
        hit.section == Section::Code
            && hit.symbol.as_ref().is_some_and(|symbol| is_function(&symbol.kind))
    });
    let is_behind_another = hits.iter().any(|hit| {
        let symbol = hit.symbol.as_ref();
        symbol.is_some_and(|symbol| symbol.indexed_as.is_some() && !is_on_one_line(symbol))
    });
    let callers = "Callers: codemap impact <name> --in <file>";
    has_function.then(|| {
        if is_behind_another {
            format!("{callers}. Of \"a > b\" take a: b has no entry in the index.")
        } else {
            callers.to_owned()
        }
    })
}

fn hit_lines(hits: &[&Hit], unparsed: &FxHashSet<&str>, style: Style) -> Vec<String> {
    let mut lines = Vec::new();
    let mut path = None;
    let mut symbol = None;
    let mut printed = 0;
    let mut error_line = None;
    for (index, hit) in hits.iter().enumerate() {
        if path != Some(&hit.file_path) {
            path = Some(&hit.file_path);
            symbol = None;
            printed = 0;
            error_line = None;
            let is_broken = unparsed.contains(&*hit.file_path);
            let note = if is_broken { "  (syntax error: functions unknown)" } else { "" };
            lines.push(style.path(&hit.file_path) + note);
        }
        let next = hits.get(index + 1).filter(|next| next.file_path == hit.file_path);
        let end = next.map_or(u32::MAX, |next| next.line_start);
        let before = hit.before.as_deref().unwrap_or_default();
        let heading = heading(hit);
        let is_new = heading.is_some() && heading != symbol;
        let is_near_error = hit.syntax_error_line.is_some();
        let opens_symbol =
            is_new && before.is_empty() && !is_near_error && is_first_line_of_symbol(hit);
        let error = hit.syntax_error_line.map(|line| format!("(syntax error in line {line}: "));
        let error = error.unwrap_or_default();
        match &heading {
            Some((title, _))
                if is_near_error && (is_new || error_line != hit.syntax_error_line) =>
            {
                lines.push(format!("  {title}  {error}may be wrong)"));
            }
            Some((title, _)) if is_new && !opens_symbol => lines.push(format!("  {title}")),
            None if is_near_error && error_line != hit.syntax_error_line => {
                lines.push(format!("  {error}function unknown)"));
            }
            _ => {}
        }
        error_line = hit.syntax_error_line;
        let indent = if heading.is_some() { "    " } else { "  " };
        let near = |from: u32, printed: u32, texts: &[String]| -> Vec<String> {
            (from..)
                .zip(texts)
                .filter(|(line, _)| *line > printed && *line < end)
                .map(|(line, text)| format!("{indent}{line}- {text}"))
                .collect()
        };
        lines.extend(near(hit.line_start - count(before.len()), printed, before));
        let place = match &heading {
            Some((_, range)) if opens_symbol => format!("  {range}"),
            _ => format!("{indent}{}", hit.line_start),
        };
        lines.push(format!("{place}: {}", marked(hit, style)));
        let after = hit.after.as_deref().unwrap_or_default();
        lines.extend(near(hit.line_start + 1, hit.line_start, after));
        printed = (hit.line_start + count(after.len())).min(end - 1);
        symbol = heading;
        if let Some(more) = &hit.more_in_symbol {
            let first: Vec<_> = more.first_lines.iter().map(ToString::to_string).collect();
            let dots = if more.lines > first.len() { ", …" } else { "" };
            lines.push(format!("{indent}+{} more here: {}{dots}", more.lines, first.join(", ")));
        }
    }
    lines
}

fn not_shown(section: &SectionCount) -> Option<String> {
    let not_shown = &section.not_shown;
    if not_shown.count.lines == 0 {
        return None;
    }
    let mut folders: Vec<_> = not_shown
        .folders
        .iter()
        .map(|one| format!("{} {}", one.folder, js::number_with_commas(one.count.lines)))
        .collect();
    let in_them: usize = not_shown.folders.iter().map(|one| one.count.lines).sum();
    let rest = not_shown.count.lines - in_them;
    if rest > 0 {
        folders.push(format!("other folders {}", js::number_with_commas(rest)));
    }
    Some(format!("  not shown: {}: {}", lines_in_files(not_shown.count), folders.join(", ")))
}

const fn is_on_one_line(symbol: &EnclosingSymbol) -> bool {
    symbol.line_start == symbol.line_end
}

/// The line above the hits in a symbol, and its lines. Nothing for one that is
/// on one line, because the hit already shows it.
fn heading(hit: &Hit) -> Option<(String, String)> {
    let innermost = hit.symbol.as_ref()?;
    let symbol = if is_on_one_line(innermost) {
        match innermost.indexed_as.as_ref()? {
            EntryAround::Module => return None,
            EntryAround::Symbol(entry) => entry,
        }
    } else {
        innermost
    };
    if is_on_one_line(symbol) {
        return None;
    }
    let range = format!("{}-{}", symbol.line_start, symbol.line_end);
    let (label, inside) = match &symbol.indexed_as {
        None => (title(symbol), &symbol.inside),
        Some(EntryAround::Module) => (format!("<module> > {}", symbol.name), &symbol.inside),
        Some(EntryAround::Symbol(entry)) => {
            (format!("{} > {}", title(entry), symbol.name), &entry.inside)
        }
    };
    let inside = inside.as_ref().map_or_else(String::new, |inside| format!("  in {inside}"));
    Some((format!("{label}  {range}{inside}"), range))
}

const TEST_NAME_UNITS: u32 = 50;

fn is_test(symbol: &EnclosingSymbol) -> bool {
    matches!(&*symbol.kind, "describe" | "it" | "suite" | "test")
}

fn title(symbol: &EnclosingSymbol) -> String {
    let EnclosingSymbol { name, kind, .. } = symbol;
    if !is_test(symbol) {
        return name.clone();
    }
    if js::utf16_len(name) > TEST_NAME_UNITS {
        return format!("{kind} \"{}…\"", js::first_units(name, TEST_NAME_UNITS));
    }
    format!("{kind} \"{name}\"")
}

/// Whether the hit itself shows which symbol it is in.
fn is_first_line_of_symbol(hit: &Hit) -> bool {
    let is_start_cut = hit.cut.is_some_and(|cut| cut.column_start > 0);
    hit.symbol.as_ref().is_some_and(|symbol| {
        symbol.line_start == hit.line_start
            && !is_start_cut
            && symbol.indexed_as.is_none()
            && (symbol.inside.is_none() || is_test(symbol))
    })
}

fn marked(hit: &Hit, style: Style) -> String {
    let Hit { text, cut, column_start, column_end, .. } = hit;
    let offset = cut.map_or(0, |cut| cut.column_start);
    let start = js::byte_at(text, column_start - offset);
    let end = js::byte_at(text, column_end.saturating_sub(offset)).max(start);
    let is_cut_at_end = cut.is_some_and(|cut| offset + js::utf16_len(text) < cut.line_length);
    let before = &text[..start];
    [
        if offset > 0 { "…" } else { "" },
        &before[js::spaces(before)..],
        &if end > start { style.found(&text[start..end]) } else { String::new() },
        js::trim_end(&text[end..]),
        if is_cut_at_end { "…" } else { "" },
    ]
    .concat()
}
