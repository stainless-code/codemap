//! The old file without the code that moved.

use std::ops::Range;

use codemap_python::{ImportStatement, StatementKind};

use super::super::edits::Edits;
use super::super::pieces::{is_blank, whole_lines};
use super::Code;
use super::leaving::Leaving;
use super::text::{
    Group, NewLines, add_imports, line_end_of, pieces_of, remove_lines, remove_names,
};
use super::ways::Ways;
use crate::ask::Ask;

/// What an import of the old file was, for the answer.
pub(super) struct Gone {
    pub(super) at: usize,
    pub(super) line: String,
}

/// An import, and which of its names go.
type Taken<'a> = (&'a ImportStatement, Vec<usize>);

pub(super) struct Staying<'a> {
    pub(super) ask: &'a Ask<'a>,
    pub(super) ways: &'a Ways<'a>,
    pub(super) leaving: &'a Leaving<'a>,
    pub(super) keeps_export: bool,
}

impl Staying<'_> {
    /// The names that the old file imports back.
    pub(super) fn wanted_back(&self) -> Vec<String> {
        let names = self.leaving.names.iter();
        names.filter(|name| self.keeps_export || self.is_used(name)).cloned().collect()
    }

    fn is_used(&self, name: &str) -> bool {
        let code = self.leaving.code;
        code.uses_of(name).any(|it| {
            !it.is_bound && !code.is_listed(&it.place) && !self.leaving.goes(it.place.start)
        })
    }

    /// `module` is the new file, as the old one names it.
    pub(super) fn edits(&self, module: Option<&str>) -> (Edits, Vec<Gone>, Vec<(usize, String)>) {
        let code = self.leaving.code;
        let text = &*code.text;
        let mut edits = Edits::default();
        for piece in pieces_of(code, &self.leaving.moved) {
            remove_lines(text, &piece.place, &mut edits);
        }
        if !self.keeps_export {
            self.remove_from_list(&mut edits);
        }
        let back = self.wanted_back();
        let mut added = Vec::new();
        let mut lines = Vec::new();
        if let Some(module) = module.filter(|_| !back.is_empty()) {
            let (used, passed_on): (Vec<&String>, Vec<&String>) =
                back.iter().partition(|name| self.is_used(name));
            let mut add = |names: &[&String], note: &str| {
                if !names.is_empty() {
                    let names: Vec<&str> = names.iter().map(|name| name.as_str()).collect();
                    lines.push(format!("from {module} import {}{note}", names.join(", ")));
                }
            };
            add(&used, "");
            let is_said = code.is_package() || code.places.listed.is_some();
            // A linter would take it out again.
            add(&passed_on, if is_said { "" } else { "  # noqa: F401" });
        }
        let (gone, whole) = self.remove_imports(&mut edits);
        let is_gone = |at: &usize| {
            let start = code.statement(*at).place.start;
            whole.iter().any(|run| run.contains(&start))
        };
        let head = code.last_import().map_or(0, |last| last + 1);
        let gone_statements: Vec<usize> = (0..head).filter(is_gone).collect();
        let is_left = |at: usize| {
            code.statement(at).kind == StatementKind::Import && !gone_statements.contains(&at)
        };
        // The last import at the top goes, and no other one stays.
        let own = whole.first().filter(|run| {
            !(0..head).any(is_left)
                && gone_statements
                    .first()
                    .is_some_and(|at| run.contains(&code.statement(*at).place.start))
        });
        let in_place = own.filter(|_| !lines.is_empty());
        for run in &whole {
            if in_place == Some(run) {
                let line_end = line_end_of(text);
                edits.insert(run.start, lines.join(line_end) + line_end);
                edits.remove(whole_lines(text, run.clone()));
            } else {
                remove_lines(text, run, &mut edits);
            }
        }
        if let Some(own) = in_place {
            added.extend(lines.into_iter().map(|line| (own.start, line)));
        } else if !lines.is_empty() {
            let lines: NewLines = lines.into_iter().map(|line| (Group::Own, line)).collect();
            let group_of = |import: &ImportStatement| self.ways.group_of(code, import);
            added.extend(add_imports(code, &lines, group_of, &gone_statements, &mut edits));
        }
        let gone = gone.iter().map(|(import, names)| Gone {
            at: import.place.start,
            line: line_of(code, import, names),
        });
        (edits, gone.collect(), added)
    }

    /// Imports that only the moved code used, and the statements of which nothing is
    /// left.
    fn remove_imports(&self, edits: &mut Edits) -> (Vec<Taken<'_>>, Vec<Range<usize>>) {
        let code = self.leaving.code;
        // Whoever imports from a package may take any of its names.
        if code.is_package() {
            return (Vec::new(), Vec::new());
        }
        let mut gone: Vec<Taken> = Vec::new();
        for import in &code.layout.imports {
            let kind = code.statement_at(import.place.start).map(|at| code.statement(at).kind);
            if !matches!(kind, Some(StatementKind::Import | StatementKind::TypeImports)) {
                continue;
            }
            let names: Vec<usize> = (0..import.names.len())
                .filter(|at| {
                    let it = &import.names[*at];
                    let own = code.at(it.local.as_ref().unwrap_or(&it.name));
                    let own = if it.local.is_none() && import.module.is_none() {
                        own.split('.').next().unwrap_or(own)
                    } else {
                        own
                    };
                    self.is_idle(own, import)
                })
                .collect();
            if !names.is_empty() {
                gone.push((import, names));
            }
        }
        // `if TYPE_CHECKING:` can't stay without anything in it.
        let mut blocks: Vec<Range<usize>> = Vec::new();
        let is_whole = |import: &ImportStatement| is_whole_in(&gone, import);
        for statement in &code.layout.statements {
            let mut own =
                code.layout.imports.iter().filter(|it| statement.place.contains(&it.place.start));
            if statement.kind == StatementKind::TypeImports && own.all(is_whole) {
                blocks.push(statement.place.clone());
            }
        }
        self.add_words_of(&blocks, &mut gone);
        let mut whole = blocks.clone();
        for (import, names) in &gone {
            if blocks.iter().any(|block| block.contains(&import.place.start)) {
                continue;
            }
            if names.len() == import.names.len() {
                whole.push(import.place.clone());
            } else {
                remove_names(import, names, edits);
            }
        }
        whole.sort_by_key(|place| place.start);
        // Those that stand next to each other leave one gap.
        whole.dedup_by(|next, run| {
            let is_one = is_blank(&code.text[run.end..next.start]);
            if is_one {
                run.end = next.end;
            }
            is_one
        });
        (gone, whole)
    }

    /// `TYPE_CHECKING`, if only blocks that go use it.
    fn add_words_of<'c>(&'c self, blocks: &[Range<usize>], gone: &mut Vec<Taken<'c>>) {
        let code = self.leaving.code;
        let is_in_block = |at: usize| blocks.iter().any(|block| block.contains(&at));
        for import in &code.layout.imports {
            let is_it = |at: &usize| {
                let name = &import.names[*at];
                let own = code.at(name.local.as_ref().unwrap_or(&name.name));
                let mut uses = code.uses_of(own).filter(|it| !it.is_bound).peekable();
                let in_blocks = |at: usize| is_in_block(at) || self.leaving.goes(at);
                uses.peek().is_some_and(|_| !blocks.is_empty())
                    && uses.all(|it| in_blocks(it.place.start))
                    && !self.is_taken(own)
            };
            let names: Vec<usize> = (0..import.names.len()).filter(is_it).collect();
            if names.is_empty() || is_in_block(import.place.start) {
                continue;
            }
            match gone.iter_mut().find(|(it, _)| it.place == import.place) {
                Some((_, all)) => {
                    all.extend(names);
                    all.sort_unstable();
                    all.dedup();
                }
                None => gone.push((import, names)),
            }
        }
    }

    fn is_idle(&self, name: &str, import: &ImportStatement) -> bool {
        let code = self.leaving.code;
        let was_needed =
            code.uses_of(name).any(|it| !it.is_bound && self.leaving.goes(it.place.start));
        let end = code.text[import.place.end..]
            .find('\n')
            .map_or(code.text.len(), |at| import.place.end + at);
        let is_said_to_stay = code.text[import.place.start..end].contains("noqa");
        was_needed && !self.leaving.is_left(name) && !is_said_to_stay && !self.is_taken(name)
    }

    /// Whether somebody imports the name from the old file.
    fn is_taken(&self, name: &str) -> bool {
        self.ask.has(
            "SELECT 1 FROM imports i JOIN import_specifiers s ON s.import_id = i.id
             WHERE i.resolved_path = ?1 AND s.imported_name = ?2",
            [&self.leaving.code.path, name],
        )
    }

    /// Takes the names out of `__all__`.
    fn remove_from_list(&self, edits: &mut Edits) {
        let code = self.leaving.code;
        let text = &*code.text;
        for place in code.places.listed.iter().flatten() {
            if !self.leaving.has(code.at(place)) || self.leaving.goes(place.start) {
                continue;
            }
            let start = text[..place.start].trim_end_matches(['"', '\'']).len();
            let end = text.len() - text[place.end..].trim_start_matches(['"', '\'']).len();
            let rest = text[end..].trim_start_matches([' ', '\t']);
            if let Some(rest) = rest.strip_prefix(',') {
                let spaces = rest.len() - rest.trim_start_matches([' ', '\t']).len();
                let end = text.len() - rest.len() + spaces;
                let is_last = text[end..].starts_with(['\n', '\r']);
                let before = text[..start].trim_end_matches([' ', '\t']);
                let start = if is_last && !before.ends_with('\n') { before.len() } else { start };
                edits.remove(whole_lines(text, start..end));
            } else {
                // The last one, without a comma behind it.
                let before = text[..start].trim_ascii_end();
                let start = if before.ends_with(',') { before.len() - 1 } else { start };
                edits.remove(start..end);
            }
        }
    }
}

fn is_whole_in(gone: &[Taken], import: &ImportStatement) -> bool {
    gone.iter().any(|(it, names)| it.place == import.place && names.len() == it.names.len())
}

fn line_of(code: &Code, import: &ImportStatement, names: &[usize]) -> String {
    let names: Vec<&str> = names.iter().map(|at| code.at(&import.names[*at].whole())).collect();
    match &import.module {
        Some(module) => format!("from {} import {}", code.at(module), names.join(", ")),
        None => format!("import {}", names.join(", ")),
    }
}
