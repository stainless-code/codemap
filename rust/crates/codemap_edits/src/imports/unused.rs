//! Takes unused names out of import statements.

use std::sync::LazyLock;

use codemap_js::oxc::ast::ast::{ImportDeclaration, ImportDeclarationSpecifier, Statement};
use codemap_js::oxc::span::{GetSpan, Span};
use codemap_js::{Allocator, Source};
use codemap_modules::{Jsx, Modules};
use codemap_text::js;
use regex::Regex;
use rustc_hash::FxHashSet;
use serde_json::Value;

use super::names::{Specifier, without};
use super::{set, without_edit_columns};
use crate::line_edits::byte_at;
use crate::rename::skipped::uses_type_in_docs;
use crate::rows::{Row, text, whole_number};
use crate::sources::is_module_statement;

/// Why a statement stays without its names: `import "./init"`.
const RUNS_WHEN_LOADED: &str = "runs_when_loaded";
const BYTE_ORDER_MARK: char = '\u{feff}';

pub(super) struct UnusedImports<'a> {
    modules: &'a dyn Fn() -> &'a Modules,
    path: String,
    text: String,
    /// Names that JSX uses without saying so, such as `React`.
    for_jsx: FxHashSet<String>,
    /// TypeScript counts `{@link Name}` as a use.
    linked: FxHashSet<String>,
    /// The comments of JSDoc in JavaScript, where they hold the types.
    docs: Vec<String>,
}

/// One of the names in `edit_payload`.
struct Name {
    text: String,
    is_default: bool,
    is_unused: bool,
    /// UTF-16 columns, for a statement on one line.
    start: u64,
    end: u64,
}

impl Name {
    fn of(value: &Value) -> Option<Self> {
        Some(Self {
            text: value.get("name")?.as_str()?.to_owned(),
            is_default: value.get("kind")?.as_str()? == "default",
            is_unused: value.get("unused")?.as_u64()? == 1,
            start: whole_number(value.get("start")?)?,
            end: whole_number(value.get("end")?)?,
        })
    }
}

/// A line that changes.
struct Change<'a> {
    line: u32,
    before: &'a str,
    after: String,
}

impl<'a> UnusedImports<'a> {
    /// `jsx` says how JSX is compiled, if there is any.
    pub(super) fn of(
        path: &str,
        text: String,
        modules: &'a dyn Fn() -> &'a Modules,
        jsx: Option<&dyn Fn() -> Jsx>,
    ) -> Self {
        static LINK: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\{@link(?:code|plain)?\s+([\p{ID_Start}$_][\p{ID_Continue}$]*)")
                .expect("a valid pattern")
        });
        let is_javascript =
            [".js", ".jsx", ".mjs", ".cjs"].iter().any(|ending| path.ends_with(ending));
        let mut docs = Vec::new();
        let mut linked = FxHashSet::default();
        let mut for_jsx = FxHashSet::default();
        if jsx.is_some() || text.contains("{@link") || (is_javascript && text.contains("/**")) {
            let arena = Allocator::default();
            let source = Source::read_with_components(&arena, path, &text);
            let comments = source.iter().flat_map(|source| &source.program.comments);
            let blocks: Vec<_> = comments.filter(|comment| comment.is_block()).collect();
            for comment in blocks.iter().filter(|comment| comment.is_jsdoc()) {
                let comment = comment.content_span().source_text(&text);
                linked.extend(LINK.captures_iter(comment).map(|link| link[1].to_owned()));
                if is_javascript {
                    docs.push(comment.to_owned());
                }
            }
            if let Some(jsx) = jsx {
                let blocks: Vec<_> =
                    blocks.iter().map(|it| it.content_span().source_text(&text)).collect();
                for_jsx = names_for_jsx(&blocks.join("\n"), &jsx());
            }
        }
        Self { modules, path: path.to_owned(), text, for_jsx, linked, docs }
    }

    pub(super) fn rows(&self, row: &Row, line: u64) -> Vec<Row> {
        let payload = text(row, "edit_payload").unwrap_or_default();
        let names: Option<Vec<Name>> = serde_json::from_str::<Vec<Value>>(payload)
            .ok()
            .and_then(|names| names.iter().map(Name::of).collect());
        let last_line = row.get("line_end").and_then(whole_number);
        let (Some(names), Some(last_line)) = (names, last_line) else { return Vec::new() };
        let is_unused = |name: &&Name| {
            name.is_unused
                && !self.for_jsx.contains(&name.text)
                && !self.docs.iter().any(|comment| uses_type_in_docs(comment, &name.text))
        };
        let unused: Vec<&str> =
            names.iter().filter(is_unused).map(|name| name.text.as_str()).collect();
        if unused.is_empty() {
            return Vec::new();
        }
        let (linked, removed): (Vec<&str>, Vec<&str>) =
            unused.iter().copied().partition(|name| self.linked.contains(*name));
        let mut base = without_edit_columns(row);
        set(&mut base, &[("unused_names", list(unused)), ("link_only_names", list(linked))]);
        if removed.is_empty() {
            return vec![base];
        }
        let is_statement = text(row, "edit_kind") == Some("statement");
        let loads = if removed.len() == names.len() { self.loads(row) } else { None };
        let changes = if let Some(seen_at) = loads {
            set(&mut base, &[("why", RUNS_WHEN_LOADED.into()), ("seen_at", seen_at)]);
            self.only_load(line, last_line)
        } else if is_statement {
            self.cut_statement(line, last_line, &removed)
        } else {
            self.cut_line(line, &names, &removed).map(|change| vec![change])
        };
        let to_row = |change: Change| {
            let is_whole = if is_statement {
                js::trim(&change.after).is_empty()
            } else {
                removed.len() == names.len()
            };
            let mut row = base.clone();
            if is_statement {
                set(
                    &mut row,
                    &[("line_start", change.line.into()), ("line_end", change.line.into())],
                );
            }
            let kind = if is_whole { "import_line" } else { "import_specifier" };
            set(
                &mut row,
                &[
                    ("location_kind", kind.into()),
                    ("before_pattern", change.before.into()),
                    ("after_pattern", change.after.into()),
                ],
            );
            row
        };
        changes.into_iter().flatten().map(to_row).collect()
    }

    /// `rows` are all of this file. Without its last import, it may be a script,
    /// whose names are there for all files and whose `declare module` replaces a
    /// module. An `export {}` keeps it what it is.
    pub(super) fn keep_module(&self, rows: &mut [Row]) {
        let is_empty =
            |row: &&Row| text(row, "after_pattern").is_some_and(|after| js::trim(after).is_empty());
        let emptied: FxHashSet<u64> = rows
            .iter()
            .filter(is_empty)
            .filter_map(|row| row.get("line_start").and_then(whole_number))
            .collect();
        let arena = Allocator::default();
        let source = if emptied.is_empty() {
            None
        } else {
            Source::read_with_components(&arena, &self.path, &self.text)
        };
        let Some(source) = source else { return };
        let line = |span: Span| u64::from(source.lines.line(span.start));
        let statements = source.program.body.iter().filter(|it| is_module_statement(it));
        let spans: Vec<Span> = statements.map(GetSpan::span).collect();
        let Some(first) = spans.first().copied() else { return };
        if !spans.iter().all(|span| emptied.contains(&line(*span))) {
            return;
        }
        let is_first =
            |row: &&mut Row| row.get("line_start").and_then(whole_number) == Some(line(first));
        if let Some(row) = rows.iter_mut().find(is_first) {
            let mark = text(row, "after_pattern").unwrap_or_default();
            let end = if first.source_text(&self.text).ends_with(';') { ";" } else { "" };
            let after = format!("{mark}export {{}}{end}");
            set(row, &[("after_pattern", after.into())]);
        }
    }

    /// What does something when the statement loads it: a file, or a package,
    /// which has no place in the project.
    fn loads(&self, row: &Row) -> Option<Value> {
        let file = text(row, "edit_loads")?;
        if (self.modules)().drops_unused_imports(&self.path) {
            return None;
        }
        if !file.is_empty() {
            return Some(file.into());
        }
        let may_run = (self.modules)().package_may_run(&self.path, text(row, "source")?);
        may_run.then_some(Value::Null)
    }

    /// `import "./init";` for `import { unused } from "./init";`
    fn only_load(&self, first: u64, last: u64) -> Option<Vec<Change<'_>>> {
        let arena = Allocator::default();
        let source = Source::read_with_components(&arena, &self.path, &self.text)?;
        let statement = find_statement(&source, first, last)?;
        let kept = &self.text[statement.source.span.start as usize..statement.span.end as usize];
        let (first, last) = (u32::try_from(first).ok()?, u32::try_from(last).ok()?);
        let before = line_of(&self.text, first)?;
        let start = &before[..before.find("import")?];
        let mut lines = kept.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line));
        let mut after = vec![format!("{start}import {}", lines.next()?)];
        after.extend(lines.map(str::to_owned));
        let changes = (first..=last).enumerate().filter_map(|(at, line)| {
            let after = after.get(at).cloned().unwrap_or_default();
            Some(Change { line, before: line_of(&self.text, line)?, after })
        });
        Some(changes.filter(|change| change.before != change.after).collect())
    }

    fn cut_line(&self, line: u64, names: &[Name], removed: &[&str]) -> Option<Change<'_>> {
        let arena = Allocator::default();
        let source = Source::read_with_components(&arena, &self.path, &self.text)?;
        find_statement(&source, line, line)?;
        let line = u32::try_from(line).ok()?;
        let before = line_of(&self.text, line)?;
        if removed.len() == names.len() {
            return Some(Change { line, before, after: emptied(before) });
        }
        let mut specifiers = names
            .iter()
            .map(|name| {
                Some(Specifier {
                    place: byte_at(before, name.start)?..byte_at(before, name.end)?,
                    is_default: name.is_default,
                    is_removed: removed.contains(&&*name.text),
                })
            })
            .collect::<Option<Vec<_>>>()?;
        specifiers.sort_by_key(|name| name.place.start);
        let after = without(before, &specifiers).filter(|after| after != before)?;
        Some(Change { line, before, after })
    }

    /// One change for each line. Nothing if the result has a syntax error.
    fn cut_statement(&self, first: u64, last: u64, removed: &[&str]) -> Option<Vec<Change<'_>>> {
        let arena = Allocator::default();
        let source = Source::read_with_components(&arena, &self.path, &self.text)?;
        let statement = find_statement(&source, first, last)?;
        let specifiers = statement.specifiers.as_ref()?;
        let (first, last) = (u32::try_from(first).ok()?, u32::try_from(last).ok()?);
        let mut lines: Vec<String> = (first..=last)
            .map(|line| Some(line_of(&self.text, line)?.to_owned()))
            .collect::<Option<_>>()?;
        let is_removed =
            |specifier: &&ImportDeclarationSpecifier| removed.contains(&&*specifier.local().name);
        // From right to left, so the places in front stay where they are.
        let mut cuts: Vec<_> = specifiers.iter().filter(is_removed).collect();
        cuts.reverse();
        if cuts.len() == specifiers.len() {
            for line in &mut lines {
                *line = emptied(line);
            }
        } else {
            for cut in &cuts {
                let span = cut.span();
                let line = source.lines.line(span.start);
                if source.lines.line(span.end - 1) != line {
                    return None;
                }
                let start = source.lines.offset(&self.text, line, 0)?;
                let place = (span.start - start) as usize..(span.end - start) as usize;
                let is_default =
                    matches!(cut, ImportDeclarationSpecifier::ImportDefaultSpecifier(_));
                let text = &mut lines[(line - first) as usize];
                *text = cut_name(text, place, is_default)?;
            }
        }
        let changes: Vec<_> = (first..=last)
            .zip(lines)
            .filter_map(|(line, after)| {
                Some(Change { line, before: line_of(&self.text, line)?, after })
            })
            .filter(|change| !js::trim(change.before).is_empty() && change.before != change.after)
            .collect();
        let is_readable = {
            let after = with_lines(&self.text, &changes);
            let arena = Allocator::default();
            Source::read_with_components(&arena, &self.path, &after)
                .is_some_and(|after| !after.has_errors)
        };
        (is_readable && !cuts.is_empty()).then_some(changes)
    }
}

fn list(mut names: Vec<&str>) -> Value {
    names.sort_by(|a, b| js::compare(a, b));
    Value::from(names).to_string().into()
}

/// A name and its comma, and the line if nothing else was on it.
fn cut_name(line: &str, place: std::ops::Range<usize>, is_default: bool) -> Option<String> {
    let is_blank = [' ', '\t'];
    let (mut before, mut after) = (&line[..place.start], &line[place.end..]);
    if let Some(rest) = after.trim_start_matches(is_blank).strip_prefix(',') {
        after = rest.trim_start_matches(is_blank);
    } else if is_default {
        return None;
    } else if let Some(rest) = before.trim_end_matches(is_blank).strip_suffix(',') {
        before = rest.trim_end_matches(is_blank);
    }
    let cut = format!("{before}{after}");
    let is_empty = js::trim(&cut).is_empty();
    Some(if is_empty { String::new() } else { js::trim_end(&cut).to_owned() })
}

fn emptied(line: &str) -> String {
    if line.starts_with(BYTE_ORDER_MARK) { BYTE_ORDER_MARK.into() } else { String::new() }
}

fn line_of(text: &str, line: u32) -> Option<&str> {
    let line = text.split('\n').nth((line as usize).checked_sub(1)?)?;
    Some(line.strip_suffix('\r').unwrap_or(line))
}

fn with_lines(text: &str, changes: &[Change]) -> String {
    let mut lines: Vec<&str> = text.split('\n').collect();
    for change in changes {
        lines[change.line as usize - 1] = &change.after;
    }
    lines.join("\n")
}

/// The import on exactly these lines, with nothing else and no comment there.
/// In a file with a syntax error, nobody knows what is used.
fn find_statement<'s, 'a>(
    source: &'s Source<'a>,
    first: u64,
    last: u64,
) -> Option<&'s ImportDeclaration<'a>> {
    if source.has_errors {
        return None;
    }
    let line = |offset| u64::from(source.lines.line(offset));
    let mut imports = source.program.body.iter().filter_map(|statement| match statement {
        Statement::ImportDeclaration(import) => Some(&**import),
        _ => None,
    });
    let import =
        imports.find(|it| line(it.span.start) == first && line(it.span.end - 1) == last)?;
    let (start, end) = (import.span.start, import.span.end);
    let is_blank = [' ', '\t'];
    let before = source.text[..start as usize].rsplit('\n').next()?;
    let before = before.strip_prefix(BYTE_ORDER_MARK).unwrap_or(before);
    let after = source.text[end as usize..].split('\n').next()?;
    let after = after.strip_suffix('\r').unwrap_or(after);
    let is_alone = before.trim_matches(is_blank).is_empty()
        && after.trim_matches(is_blank).is_empty()
        && !source.program.comments.iter().any(|it| it.span.start < end && it.span.end > start);
    is_alone.then_some(import)
}

/// `React` and what else JSX becomes a call of. Comments go before the tsconfig.
fn names_for_jsx(comments: &str, options: &Jsx) -> FxHashSet<String> {
    static PRAGMA: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"@(jsxRuntime|jsxImportSource|jsxFrag|jsx)\s+([\w$.@/-]+)")
            .expect("a valid pattern")
    });
    let pragma = |name: &str| {
        let mut all = PRAGMA.captures_iter(comments);
        all.find(|found| &found[1] == name).map(|found| found[2].to_owned())
    };
    let runtime = pragma("jsxRuntime");
    let factory = pragma("jsx");
    let is_automatic = runtime.as_deref() == Some("automatic")
        || pragma("jsxImportSource").is_some()
        || (runtime.as_deref() != Some("classic")
            && factory.is_none()
            && matches!(options.mode.as_deref(), Some("react-jsx" | "react-jsxdev" | "preserve")));
    if is_automatic {
        return FxHashSet::default();
    }
    let namespace = options.namespace.clone().unwrap_or_else(|| "React".to_owned());
    let factory = factory.or_else(|| options.factory.clone()).unwrap_or_else(|| namespace.clone());
    let fragment = pragma("jsxFrag").or_else(|| options.fragment.clone()).unwrap_or(namespace);
    let first_part = |name: String| name.split('.').next().unwrap_or_default().to_owned();
    [factory, fragment].into_iter().map(first_part).collect()
}
