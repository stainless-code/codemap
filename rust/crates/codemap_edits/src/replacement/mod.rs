//! `migrate-deprecated` with `replacement_from`: every use gets the new name, and
//! each file the import that it needs.

mod edits;
mod imports;

use std::path::Path;

use codemap_js::{Allocator, Source};
use codemap_modules::{Example, ImportKind, Modules, is_built_in};
use codemap_project::{Config, paths};
use rusqlite::params;
use rusqlite::types::Value;
use rustc_hash::FxHashSet;

use crate::ask::Ask;
use crate::rows::{Row, text, whole_number};
use crate::sources::read_text;
use crate::{Place, Problem};
use edits::Edits;
use imports::{Imports, NewName, Old};

pub(crate) const RECIPE: &str = "migrate-deprecated";

/// In front of the text of a row that is nothing without an import.
const NEEDS_IMPORT: char = '\0';

const TYPES: [&str; 2] = ["interface", "type"];

pub(crate) struct Replacement<'a> {
    ask: &'a Ask<'a>,
    root: &'a Path,
    modules: &'a Modules,
    symbol: &'a str,
    /// `clock.now`
    path: &'a str,
    /// `clock`
    name: &'a str,
    module: Module,
    /// It is only a type.
    is_type: bool,
    /// The files from which the module of the replacement can be reached.
    leads_to: FxHashSet<String>,
}

enum Module {
    File(String),
    Package(String),
}

#[derive(Default)]
pub(crate) struct Replaced {
    /// Of the uses, and of the imports.
    pub(crate) uses: Vec<Row>,
    pub(crate) imports: Vec<Row>,
    /// Files that stay whole, and cycles.
    pub(crate) left_alone: Vec<Place>,
    /// File and line of the imports behind the uses. They are no uses themselves.
    pub(crate) old_imports: FxHashSet<(String, u64)>,
}

/// The value of `replacement_from`, if there is one.
pub(crate) fn module_in(recipe: &str, values: &[Value]) -> Option<String> {
    match values.get(4) {
        Some(Value::Text(from)) if recipe == RECIPE && !from.is_empty() => Some(from.clone()),
        _ => None,
    }
}

fn refuse<T>(message: impl std::fmt::Display) -> Result<T, Problem> {
    Err(Problem::Refused(format!("codemap apply {RECIPE}: {message}")))
}

impl<'a> Replacement<'a> {
    pub(crate) fn of(
        ask: &'a Ask<'a>,
        config: &'a Config,
        modules: &'a Modules,
        values: &'a [Value],
        from: &str,
    ) -> Result<Self, Problem> {
        let text = |at: usize| match values.get(at) {
            Some(Value::Text(text)) => text.as_str(),
            _ => "",
        };
        let (symbol, path) = (text(0), text(1));
        let name = path.split('.').next().unwrap_or_default();
        let file = paths::in_project(&config.root, from);
        let mut replacement = Self {
            ask,
            root: &config.root,
            modules,
            symbol,
            path,
            name,
            module: Module::Package(from.to_owned()),
            is_type: false,
            leads_to: FxHashSet::default(),
        };
        if ask.has_file(&file) {
            replacement.is_type = replacement.look_at_export(&file)?;
            replacement.leads_to = ask
                .texts(
                    "WITH RECURSIVE reached(path) AS (
                       SELECT ?1 UNION
                       SELECT d.to_path FROM reached r JOIN dependencies d ON d.from_path = r.path
                     )
                     SELECT path FROM reached",
                    [&file],
                )
                .into_iter()
                .collect();
            replacement.module = Module::File(file);
        } else if !replacement.is_known_package(from) {
            return refuse(format!(
                "replacement_from \"{from}\" is neither a file of the index nor a package that this project uses."
            ));
        }
        Ok(replacement)
    }

    fn is_known_package(&self, name: &str) -> bool {
        if is_built_in(name) || self.ask.has("SELECT 1 FROM imports WHERE source = ?", [name]) {
            return true;
        }
        let users = self.ask.texts(
            "SELECT DISTINCT i.file_path FROM import_specifiers s JOIN imports i ON i.id = s.import_id
             WHERE s.imported_name = ?",
            [self.symbol],
        );
        users.iter().any(|file| self.modules.declared_package(file, name).is_some())
    }

    /// Whether the export is only a type. The symbol has to be of the same kind.
    fn look_at_export(&self, file: &str) -> Result<bool, Problem> {
        let name = self.name;
        let is_exported = self.ask.has(
            "SELECT 1 FROM exports WHERE file_path = ?1 AND name = ?2
             UNION ALL SELECT 1 FROM re_export_chains WHERE from_file = ?1 AND from_name = ?2",
            [file, name],
        );
        if !is_exported {
            return refuse(format!("{file} doesn't export \"{name}\"."));
        }
        let kinds = self.ask.texts(
            "SELECT s.kind FROM exports e
             JOIN symbols s ON s.file_path = e.file_path AND s.scope_local_id = 0
              AND s.name = COALESCE(e.re_export_imported_name, e.name)
             WHERE e.file_path = ?1 AND e.name = ?2 AND e.is_re_export = 0
             UNION SELECT s.kind FROM re_export_chains c
             JOIN symbols s ON s.file_path = c.to_file AND s.name = c.to_name
              AND s.scope_local_id = 0
             WHERE c.from_file = ?1 AND c.from_name = ?2",
            [file, name],
        );
        let needed = self.ask.texts(
            "SELECT DISTINCT kind FROM symbols
             WHERE name = ? AND scope_local_id = 0 AND doc_comment LIKE '%@deprecated%'",
            [self.symbol],
        );
        let is_type = |kind: &String| TYPES.contains(&&**kind);
        let is_only_type = !kinds.is_empty() && kinds.iter().all(is_type);
        let has_type = |kind: &String| is_type(kind) || matches!(&**kind, "class" | "enum");
        if is_only_type && needed.iter().any(|kind| !is_type(kind)) {
            return refuse(format!("\"{name}\" is only a type, and \"{}\" isn't.", self.symbol));
        }
        if !kinds.is_empty() && needed.iter().any(is_type) && !kinds.iter().any(has_type) {
            return refuse(format!("\"{}\" is a type, and \"{name}\" isn't.", self.symbol));
        }
        Ok(is_only_type)
    }

    /// `rows` are those of the recipe, sorted by file.
    pub(crate) fn run(&self, rows: Vec<Row>) -> Replaced {
        let mut all = Replaced::default();
        let own_lines = self.lines_of_itself();
        let is_in_itself = |row: &Row| {
            let line = row.get("line_start").and_then(whole_number).unwrap_or(0);
            matches!(&self.module, Module::File(own) if text(row, "file_path") == Some(own))
                && own_lines.iter().any(|(first, last)| (*first..=*last).contains(&line))
        };
        // `clock() { return now(); }` would call itself.
        let (own, rows): (Vec<Row>, Vec<Row>) = rows.into_iter().partition(is_in_itself);
        all.left_alone.extend(own.iter().map(|row| Place {
            file_path: text(row, "file_path").unwrap_or_default().to_owned(),
            line_start: row.get("line_start").and_then(whole_number).unwrap_or(1),
            reason: Some(format!("{} itself uses it", self.name)),
        }));
        let mut uses: Vec<Row> = rows
            .into_iter()
            .map(|mut row| {
                let before = text(&row, "before_pattern").unwrap_or_default();
                let before = before.strip_prefix(NEEDS_IMPORT).unwrap_or(before).to_owned();
                row.insert("before_pattern".to_owned(), before.into());
                row
            })
            .collect();
        for rows in uses.chunk_by_mut(|a, b| text(a, "file_path") == text(b, "file_path")) {
            let file = text(&rows[0], "file_path").unwrap_or_default().to_owned();
            match self.replace_in(&file, rows, &mut all) {
                Ok(()) => all.uses.extend(rows.iter().cloned()),
                Err(reason) => all.left_alone.push(Place {
                    line_start: rows[0].get("line_start").and_then(whole_number).unwrap_or(1),
                    file_path: file,
                    reason: Some(reason),
                }),
            }
        }
        all
    }

    /// The first and the last line of the replacement.
    fn lines_of_itself(&self) -> Vec<(u64, u64)> {
        let Module::File(file) = &self.module else { return Vec::new() };
        self.ask.list(
            "SELECT line_start, line_end FROM symbols
             WHERE file_path = ? AND name = ? AND scope_local_id = 0",
            [&**file, self.name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    }

    /// Or says why the file stays whole.
    fn replace_in(&self, file: &str, rows: &mut [Row], all: &mut Replaced) -> Result<(), String> {
        let text_of_file = read_text(self.root, file).ok_or("it can't be read")?;
        let arena = Allocator::default();
        let source =
            Source::read_with_components(&arena, file, &text_of_file).ok_or("it isn't code")?;
        if source.has_errors {
            return Err("it has a syntax error".to_owned());
        }
        let imports = Imports::of(&arena, &source);
        let old = self.old_imports(file, rows, &imports);
        for old in &old {
            let lines = imports.lines(old);
            all.old_imports.extend(lines.map(|line| (file.to_owned(), line)));
        }
        let is_own = matches!(&self.module, Module::File(own) if own == file);
        if is_own {
            let is_declared = self.ask.has(
                "SELECT 1 FROM symbols WHERE file_path = ? AND name = ? AND scope_local_id = 0",
                [file, self.name],
            );
            if !is_declared {
                return Err("it would import from itself".to_owned());
            }
            self.write_name(rows, self.name);
            let mut edits = Edits::new(&source);
            old.iter().filter(|old| old.goes).for_each(|old| imports.remove(old, &mut edits));
            all.imports.extend(edits.rows(file));
            return Ok(());
        }
        if imports.is_common_js(file) {
            return Err("it loads modules with `require`".to_owned());
        }
        let is_for_types = self.is_type
            || !old.is_empty() && old.iter().all(|old| imports.is_type_only(old.statement, old.at));
        let is_from_module = |statement: usize| self.is_module(file, &imports, statement);
        let known = imports.find(self.name, is_for_types, is_from_module);
        if known.is_none() && self.means_something_else(file) {
            return Err(format!("{} already means something else there", self.name));
        }
        if let Some(known) = known {
            self.write_name(rows, &known);
            let mut edits = Edits::new(&source);
            old.iter().filter(|old| old.goes).for_each(|old| imports.remove(old, &mut edits));
            all.imports.extend(edits.rows(file));
            return Ok(());
        }
        let extended = (0..imports.statements.len()).find(|at| is_from_module(*at));
        let module = match (&self.module, extended) {
            (_, Some(_)) => String::new(),
            (Module::Package(name), None) => name.clone(),
            (Module::File(target), None) => self
                .name_of_module(file, target, &imports, &old, is_for_types)
                .ok_or_else(|| format!("no import leads from there to {target}"))?,
        };
        self.write_name(rows, self.name);
        let new = NewName { name: self.name, module: &module, is_for_types };
        let mut edits = Edits::new(&source);
        let line = imports.add(&new, extended, &old, &mut edits);
        all.imports.extend(edits.rows(file));
        if !is_for_types && self.closes_a_cycle(file) {
            let Module::File(target) = &self.module else { return Ok(()) };
            all.left_alone.push(Place {
                file_path: file.to_owned(),
                line_start: line.into(),
                reason: Some(format!(
                    "the new import closes a cycle, because {target} leads back to this file"
                )),
            });
        }
        Ok(())
    }

    fn write_name(&self, rows: &mut [Row], name: &str) {
        for row in rows {
            let after = text(row, "after_pattern").unwrap_or_default();
            let start = after.strip_suffix(self.path).unwrap_or_default();
            let rest = &self.path[self.name.len()..];
            let after = format!("{start}{name}{rest}");
            row.insert("after_pattern".to_owned(), after.into());
        }
    }

    fn is_module(&self, file: &str, imports: &Imports, statement: usize) -> bool {
        let source = &imports.statements[statement].module;
        match &self.module {
            Module::Package(name) => source == name,
            Module::File(target) => {
                let found = self.modules.resolve(file, source, ImportKind::Import);
                found.as_ref() == Some(target)
            }
        }
    }

    /// Like the import of the old name, or like another one: in this file, or in
    /// any file of the project.
    fn name_of_module(
        &self,
        file: &str,
        target: &str,
        imports: &Imports,
        old: &[Old],
        is_for_types: bool,
    ) -> Option<String> {
        let kind = if is_for_types { ImportKind::Type } else { ImportKind::Import };
        let like = |in_file: &str, specifier: &str, led: &str| {
            let example = Example { file: in_file, specifier, target: led };
            self.modules.name_like(example, file, target, kind).ok()
        };
        let own = old.iter().map(|old| old.statement).chain(0..imports.statements.len());
        let own = own.map(|at| &imports.statements[at].module).find_map(|specifier| {
            let led = self.modules.resolve(file, specifier, kind)?;
            if self.ask.has_file(&led) { like(file, specifier, &led) } else { None }
        });
        own.or_else(|| {
            let others: Vec<(String, String, String)> = self.ask.list(
                "SELECT file_path, source, resolved_path FROM imports
                 WHERE resolved_path IS NOT NULL AND source LIKE '.%'
                 ORDER BY file_path = ? DESC, id LIMIT 20",
                [file],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            );
            others.iter().find_map(|(from, source, led)| like(from, source, led))
        })
    }

    /// The imports behind the uses that change, and whether something else needs
    /// them.
    fn old_imports(&self, file: &str, rows: &[Row], imports: &Imports) -> Vec<Old> {
        let number = |row: &Row, name: &str| row.get(name).and_then(whole_number).unwrap_or(0);
        let edited: FxHashSet<(u64, u64)> = rows
            .iter()
            .map(|row| (number(row, "line_start"), number(row, "column_start")))
            .collect();
        let names: FxHashSet<&str> = rows
            .iter()
            .filter_map(|row| text(row, "before_pattern")?.split(['.', '?']).next())
            .collect();
        let mut old = Vec::new();
        for (statement, import) in imports.statements.iter().enumerate() {
            for (at, name) in import.names.iter().enumerate() {
                if !names.contains(&*name.local) || !self.is_symbol(name.imported.as_deref()) {
                    continue;
                }
                let uses: Vec<(u64, u64)> = self.ask.list(
                    r#"SELECT line_start, column_start FROM "references"
                       WHERE file_path = ?1 AND name = ?2 AND kind != 'member'
                       UNION SELECT local_line, local_column FROM exports
                       WHERE file_path = ?1 AND local_line IS NOT NULL
                         AND COALESCE(re_export_imported_name, name) = ?2"#,
                    params![file, name.local],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                );
                let is_other = |place: &(u64, u64)| {
                    !edited.contains(place) && !imports.holds(statement, at, *place)
                };
                old.push(Old { statement, at, goes: !uses.iter().any(is_other) });
            }
        }
        old
    }

    /// Nothing for a default import or a namespace, whose uses have told already.
    fn is_symbol(&self, imported: Option<&str>) -> bool {
        imported.is_none_or(|imported| imported == self.symbol)
    }

    fn means_something_else(&self, file: &str) -> bool {
        self.ask.has(
            r#"SELECT 1 FROM symbols
               WHERE file_path = ?1 AND name = ?2
                 AND kind NOT IN ('method', 'property', 'getter', 'setter')
               UNION ALL SELECT 1 FROM "references"
               WHERE file_path = ?1 AND name = ?2 AND kind != 'member'
               UNION ALL SELECT 1 FROM import_specifiers WHERE file_path = ?1 AND local_name = ?2"#,
            [file, self.name],
        )
    }

    fn closes_a_cycle(&self, file: &str) -> bool {
        let Module::File(target) = &self.module else { return false };
        self.leads_to.contains(file)
            && !self.ask.has(
                "SELECT 1 FROM dependencies WHERE from_path = ? AND to_path = ?",
                [file, target],
            )
    }
}
