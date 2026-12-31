//! `impact zod`: which files import a package, and what in them uses it.

use std::rc::Rc;

use codemap_modules::{is_built_in, package_name};
use codemap_project::Config;
use codemap_text::did_you_mean;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::with_code;
use super::{Impact, ImpactQuestion, Summary, describe_cut, folders_of, nearest_rows, notes};
use crate::Problem;
use crate::affected::{OtherUsers, find_other_users};
use crate::left_out::left_out_note;
use crate::sql::{NOT_CLOSING_TAG, NOT_IMPORT_OR_EXPORT, has_rows, json, rows};
use crate::test_files::find_test_files;
use crate::walk::{
    Backend, CallSite, CallsOfCaller, Direction, Directions, Edge, Kind, Target, Termination,
    WalkedNode, count_kinds, is_in_scope,
};
use crate::words::{by_count, count, name_paths, with_commas};

const USES: &str = include_str!("package.sql");
/// Says that a package is meant, and nothing else with its name.
const PREFIX: &str = "npm:";
/// Code outside of any function, as in `calls`.
const MODULE: &str = "<module>";

/// Nothing if something else is meant.
pub(super) fn answer(
    db: &Connection,
    project: Option<&Config>,
    question: &ImpactQuestion,
) -> Result<Option<Impact>, Problem> {
    let asked = question.target.strip_prefix(PREFIX);
    let name = asked.unwrap_or(question.target);
    let names = names_in_imports(db, name)?;
    let entry = entry_of_own(db, name)?;
    if asked.is_none()
        && (names.is_empty() && entry.is_none() || means_something_else(db, name, &names)?)
    {
        return Ok(None);
    }
    if names.is_empty() {
        return Err(Problem::Refused(match entry {
            Some(entry) => format!(
                "`{name}` is a package of this project. Ask for one of its files, such as `{entry}`."
            ),
            None => unknown(db, name)?,
        }));
    }
    if question.direction == Directions::Down {
        return Err(Problem::Refused(format!(
            "Codemap doesn't read the code of packages, so it can't tell what `{name}` uses. `--direction up` lists who uses it."
        )));
    }
    let users = Users::of(db, project, question.in_path, name, &names)?;
    Ok(Some(users.describe(db, project, question, name)?))
}

/// Under which names code imports it. None if it isn't a package of others.
fn names_in_imports(db: &Connection, name: &str) -> rusqlite::Result<IndexSet<String>> {
    if name != package_name(name)
        || name.starts_with(['.', '#', '~'])
        || name.starts_with("@/")
        || name.contains(':')
    {
        return Ok(IndexSet::new());
    }
    // `package_imports` says the same, but reads all imports for it. `0` comes
    // behind `/`.
    let is_imported = "SELECT 1 FROM imports i
        WHERE (i.source = ?1 OR i.source > ?1 || '/' AND i.source < ?1 || '0')
          AND (i.resolved_path IS NULL OR instr(i.resolved_path, 'node_modules/') > 0)
          AND i.file_path NOT IN (SELECT path FROM other_language_files)
        UNION ALL SELECT 1 FROM exports e
        WHERE e.is_re_export = 1 AND e.re_export_resolved_path IS NULL
          AND (e.re_export_source = ?1 OR e.re_export_source > ?1 || '/' AND e.re_export_source < ?1 || '0')
        UNION ALL SELECT 1 FROM dynamic_imports d
        WHERE d.source_kind = 'literal'
          AND (d.resolved_path IS NULL OR instr(d.resolved_path, 'node_modules/') > 0)
          AND (d.source_text = ?1 OR d.source_text > ?1 || '/' AND d.source_text < ?1 || '0')
        LIMIT 1";
    let declared = "SELECT DISTINCT imported_as FROM declared_packages
        WHERE (package = ?1 OR imported_as = ?1)
          AND NOT EXISTS (SELECT 1 FROM package_entries e WHERE e.package_name = package)";
    let mut names: IndexSet<String> =
        rows(db, declared, [name], |row| row.get(0))?.into_iter().collect();
    if !is_built_in(name) && has_rows(db, is_imported, [name])? {
        names.insert(name.to_owned());
    }
    Ok(names)
}

/// `const express = require("express")` stands for the package too.
fn means_something_else(
    db: &Connection,
    name: &str,
    names: &IndexSet<String>,
) -> rusqlite::Result<bool> {
    let is_other = "SELECT 1 FROM symbols s WHERE s.name = ?1 AND NOT EXISTS (
        SELECT 1 FROM json_each(?2) name CROSS JOIN imports i
        WHERE i.file_path = s.file_path AND i.kind = 'require' AND i.source = name.value
          AND i.line_number BETWEEN s.line_start AND s.line_end)";
    Ok(has_rows(db, "SELECT 1 FROM files WHERE path = ?", [name])?
        || has_rows(db, is_other, [name, &json(names)])?)
}

/// For an answer about something that has the name of a package.
pub(super) fn namesake_note(db: &Connection, name: &str) -> rusqlite::Result<Option<String>> {
    let is_package = !names_in_imports(db, name)?.is_empty();
    Ok(is_package.then(|| {
        format!("`{name}` is a package too: `codemap impact {PREFIX}{name}` lists who uses that.")
    }))
}

/// A file that a package of the project offers to others.
fn entry_of_own(db: &Connection, name: &str) -> rusqlite::Result<Option<String>> {
    let sql = "SELECT file_path FROM package_entries
        WHERE package_name = ? AND file_path IS NOT NULL ORDER BY subpath != '.', subpath LIMIT 1";
    Ok(rows(db, sql, [name], |row| row.get(0))?.pop())
}

fn unknown(db: &Connection, name: &str) -> rusqlite::Result<String> {
    let known: Vec<String> = rows(
        db,
        "SELECT package FROM declared_packages UNION SELECT package FROM package_imports",
        [],
        |row| row.get(0),
    )?;
    let known: Vec<&str> = known.iter().map(String::as_str).collect();
    Ok(format!(
        "The project doesn't have a package `{name}`: no `package.json` asks for it, and no file imports it.{}",
        did_you_mean(name, &known)
    ))
}

/// Who uses a package.
struct Users {
    /// All files that load it, with those that only do so by its name as text.
    files: IndexSet<String>,
    rows: Vec<WalkedNode>,
    tests: FxHashSet<String>,
    only_types: usize,
    /// Why the list may lack something.
    open_ends: Vec<String>,
    /// The packages that bring it, if nobody imports it.
    needed_by: Vec<String>,
}

impl Users {
    fn of(
        db: &Connection,
        project: Option<&Config>,
        in_path: Option<&str>,
        name: &str,
        names: &IndexSet<String>,
    ) -> Result<Self, Problem> {
        let is_asked = |file: &str| in_path.is_none_or(|scope| is_in_scope(file, scope));
        let importing = "SELECT file_path, MIN(is_type_only) FROM package_imports
            WHERE package IN (SELECT value FROM json_each(?)) GROUP BY 1 ORDER BY 1";
        let mut importing: Vec<(String, bool)> =
            rows(db, importing, [json(names)], |row| Ok((row.get(0)?, row.get(1)?)))?;
        importing.retain(|(file, _)| is_asked(file));
        let only_types = importing.iter().filter(|(_, is_type_only)| *is_type_only).count();
        let mut files: IndexSet<String> = importing.into_iter().map(|(file, _)| file).collect();
        let mut others = match project {
            Some(project) => find_other_users(db, &project.root, name, names)?,
            None => OtherUsers::default(),
        };
        let is_by_text = |file: &String| is_asked(file) && !files.contains(file);
        others.loaded_in.retain(is_by_text);
        files.extend(others.loaded_in);

        let holders = holders(db, names)?;
        let mut rows: Vec<WalkedNode> =
            holders.into_iter().filter(|row| files.contains(&row.file_path)).collect();
        let used: FxHashSet<String> = rows.iter().map(|row| row.file_path.clone()).collect();
        rows.extend(files.iter().filter(|file| !used.contains(*file)).map(|file| {
            WalkedNode::new(1, Direction::Up, Edge::ImportedBy, Kind::File, file.clone())
        }));
        let tests = find_test_files(db, files.iter().map(String::as_str))?;
        rows.sort_by_cached_key(|row| {
            (tests.contains(&row.file_path), row.kind == Kind::File, row.file_path.clone())
        });

        let mut open_ends = Vec::new();
        if let Some(project) = project {
            open_ends.extend(left_out_note(db, project, "so uses in them are missing")?);
        }
        open_ends.extend(passed_on(db, name, names)?);
        open_ends.extend(unread(db, &files)?);
        if !others.named_in.is_empty() {
            open_ends.push(format!(
                "It is {}named without an import, in {}. Codemap doesn't know what a tool or a plugin does with it.",
                if files.is_empty() { "" } else { "also " },
                name_paths(&others.named_in)
            ));
        }
        let needed_by = if files.is_empty() { others.needed_by } else { Vec::new() };
        Ok(Self { files, rows, tests, only_types, open_ends, needed_by })
    }

    fn describe(
        self,
        db: &Connection,
        project: Option<&Config>,
        question: &ImpactQuestion,
        name: &str,
    ) -> Result<Impact, Problem> {
        let limit = question.limit.unwrap_or(super::DEFAULT_SHOWN);
        let shown = if question.is_summary { Vec::new() } else { nearest_rows(&self.rows, limit) };
        let (matches, left_out) = with_code(db, project, &shown)?;
        let mut answer = self.sentences(name);
        if !question.is_summary && shown.len() < self.rows.len() {
            let cut = describe_cut(shown.len(), self.rows.len(), Termination::Exhausted);
            answer = format!("{answer} {cut}");
        }
        let (folders, more_folders) = folders_of(&self.rows.iter().collect::<Vec<_>>());
        let terminated_by = if self.open_ends.is_empty() && question.index_warning.is_none() {
            Termination::Exhausted
        } else {
            Termination::NotEverythingChecked
        };
        let mut said: Vec<String> =
            question.index_warning.map(notes::outdated_index_note).into_iter().collect();
        said.extend(self.open_ends);
        said.extend(notes::left_out_code_notes(&left_out));
        Ok(Impact {
            answer,
            warning: None,
            note: (!said.is_empty()).then(|| said.join(" ")),
            folders,
            more_folders,
            target: Target::package(name),
            direction: Directions::Up,
            via: &[Backend::Imports],
            depth_limit: 1,
            skipped_backends: Vec::new(),
            base_members: Vec::new(),
            matches,
            summary: Summary {
                nodes: self.rows.len(),
                max_depth_reached: u32::from(!self.rows.is_empty()),
                by_kind: count_kinds(&self.rows),
                terminated_by,
                uses: None,
                uses_by_name: None,
                uses_without_call: None,
                uses_as_type: None,
            },
            possible_calls: None,
            not_checked: None,
            still_named: None,
        })
    }

    fn sentences(&self, name: &str) -> String {
        let files = self.files.len();
        if files == 0 {
            let through = if self.needed_by.is_empty() {
                String::new()
            } else {
                let packages: Vec<String> =
                    self.needed_by.iter().map(|package| format!("`{package}`")).collect();
                format!(" It comes with {}.", name_paths(&packages))
            };
            return format!("No file imports the package `{name}`.{through}");
        }
        let mut kinds = Vec::new();
        if !self.tests.is_empty() {
            kinds.push(format!("{} with tests", with_commas(self.tests.len())));
        }
        if self.only_types > 0 {
            kinds.push(format!("{} only for types", with_commas(self.only_types)));
        }
        let kinds =
            if kinds.is_empty() { String::new() } else { format!(" ({})", kinds.join(", ")) };
        let is_definition = |row: &&WalkedNode| row.symbol_id.is_some();
        let users = match self.rows.iter().filter(is_definition).count() {
            0 => String::new(),
            many => {
                format!(
                    " {} in them {} it.",
                    count(many, "definition"),
                    by_count(many, "uses", "use")
                )
            }
        };
        format!(
            "{} {} the package `{name}`{kinds}.{users}",
            count(files, "file"),
            by_count(files, "imports", "import")
        )
    }
}

/// What uses a name of the package: the innermost function, class, type or
/// constant, one row for each.
fn holders(db: &Connection, names: &IndexSet<String>) -> rusqlite::Result<Vec<WalkedNode>> {
    struct Use {
        at: Rc<CallSite>,
        /// Its id, name and line. Nothing outside of all of them.
        holder: Option<(i64, String, u32)>,
    }
    let sql = USES
        .replace("{NOT_IMPORT_OR_EXPORT}", NOT_IMPORT_OR_EXPORT)
        .replace("{NOT_CLOSING_TAG}", NOT_CLOSING_TAG);
    let uses = rows(db, &sql, [json(names)], |row| {
        let holder = match row.get(4)? {
            Some(id) => Some((id, row.get(5)?, row.get(6)?)),
            None => None,
        };
        let at = CallSite::of_use(row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        Ok(Use { at: Rc::new(at), holder })
    })?;
    let mut groups: IndexMap<(String, Option<i64>), Vec<Use>> = IndexMap::new();
    for one in uses {
        let key = (one.at.file_path.clone(), one.holder.as_ref().map(|(id, ..)| *id));
        groups.entry(key).or_default().push(one);
    }
    let node = |((file, symbol_id), uses): ((String, Option<i64>), Vec<Use>)| {
        let (name, line_start) = match &uses[0].holder {
            Some((_, name, line)) => (name.clone(), Some(*line)),
            None => (MODULE.to_owned(), None),
        };
        WalkedNode {
            name: Some(name),
            line_start,
            symbol_id,
            calls: Some(CallsOfCaller {
                lines: uses.iter().map(|one| one.at.line_start).collect(),
                first: Rc::clone(&uses[0].at),
                callee_ids: IndexSet::new(),
            }),
            ..WalkedNode::new(1, Direction::Up, Edge::UsedBy, Kind::Symbol, file)
        }
    };
    Ok(groups.into_iter().map(node).collect())
}

/// Files that export names of the package as their own.
fn passed_on(
    db: &Connection,
    name: &str,
    names: &IndexSet<String>,
) -> rusqlite::Result<Option<String>> {
    let sql = "SELECT DISTINCT e.file_path FROM exports e
        WHERE e.re_export_source IS NOT NULL AND EXISTS (
          SELECT 1 FROM json_each(?) name WHERE e.re_export_source = name.value
            OR substr(e.re_export_source, 1, length(name.value) + 1) = name.value || '/')
        ORDER BY 1";
    let files: Vec<String> = rows(db, sql, [json(names)], |row| row.get(0))?;
    let Some(first) = files.first() else { return Ok(None) };
    Ok(Some(format!(
        "{} {} names of `{name}` on. Who imports them from there isn't in the list: `codemap impact {first}`.",
        name_paths(&files),
        by_count(files.len(), "passes", "pass")
    )))
}

/// Files whose imports are known, but not what they do with them.
fn unread(db: &Connection, files: &IndexSet<String>) -> rusqlite::Result<Option<String>> {
    let sql = "SELECT path FROM import_only_files
        WHERE path IN (SELECT value FROM json_each(?)) ORDER BY 1";
    let unread: Vec<String> = rows(db, sql, [json(files)], |row| row.get(0))?;
    Ok((!unread.is_empty()).then(|| {
        format!(
            "Codemap reads only the imports of {}, so it doesn't know what in {} uses the package.",
            name_paths(&unread),
            by_count(unread.len(), "it", "them")
        )
    }))
}
