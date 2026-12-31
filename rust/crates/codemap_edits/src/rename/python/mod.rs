//! Gives a function, a class or a variable of a module in Python another name.
//!
//! It reads every file that has the name, and follows it from the module that
//! declares it: through `from a import save`, `from a import *`, `a.save` and
//! `__all__`. Then each changed file is read again. Every name has to mean the same
//! as before, or nothing is renamed.

mod fixtures;
mod follow;
mod mentions;

use std::path::Path;

use codemap_modules::{PythonModules, Target};
use codemap_python::{NameUse, Places, is_keyword, is_name, places, places_with_variables};
use codemap_text::{Lines, count, hash};
use rayon::prelude::*;
use rusqlite::params;
use serde_json::{Value, json};

use super::{Rename, Renamed};
use crate::Place;
use crate::ask::Ask;
use crate::rows::Row;
use crate::sources::read_text;
use fixtures::Asks;
pub(crate) use fixtures::{has_tests, reaches};
pub(crate) use follow::module_of_object;
use follow::{Edited, Follow};
pub(crate) use mentions::{Look, Mentions};

pub(crate) struct PythonRename<'a> {
    pub(crate) ask: &'a Ask<'a>,
    pub(crate) root: &'a Path,
    pub(crate) modules: &'a PythonModules,
    /// `pyproject.toml` and the like, which can name a function to start.
    pub(crate) manifests: &'a [String],
    pub(crate) rename: &'a Rename,
}

struct Symbol {
    file: String,
    kind: String,
    line: u32,
    scope: u32,
    is_in_class: bool,
    parent: Option<String>,
    is_fixture: bool,
}

/// A file with the old name, or one where the new name could mean something.
struct File {
    path: String,
    text: String,
    lines: Lines,
    /// Nothing for a file with a syntax error.
    places: Option<Places>,
}

impl File {
    fn line(&self, at: usize) -> u32 {
        self.lines.line(count(at))
    }

    fn place(&self, at: usize) -> String {
        format!("{}:{}", self.path, self.line(at))
    }
}

/// Whether the symbol is one of Python.
pub(crate) fn is_for_python(ask: &Ask, rename: &Rename) -> bool {
    let language = match &rename.define_in {
        Some(file) => ask.unfollowed_language(file),
        None => ask.unfollowed_symbol(&rename.old_name).map(|(_, language)| language),
    };
    language == Some("Python")
}

/// The path of a module, with or without its types: `a.py` for `a.pyi`.
fn module_of(path: &str) -> &str {
    path.strip_suffix(".pyi").map_or(path, |stem| &path[..stem.len() + ".py".len()])
}

/// The module in the project that `name` means in this file.
fn find_module(modules: &PythonModules, file: &str, name: &str) -> Option<String> {
    match modules.find(file, name) {
        Target::File(path) => Some(module_of(&path).to_owned()),
        _ => None,
    }
}

impl PythonRename<'_> {
    pub(crate) fn run(&self) -> Result<Renamed, String> {
        let Rename { old_name, new_name, .. } = self.rename;
        self.check_question()?;
        let symbol = self.find_symbol()?;
        let files = self.read_files(symbol.is_fixture);
        let asks =
            if symbol.is_fixture { self.asks_for(&symbol, &files)? } else { Asks::default() };
        let edited = Follow::new(self, &files, &symbol, &asks)?.run()?;
        let mut rows = Vec::new();
        for (file, edits) in files.iter().zip(&edited.edits) {
            if edits.is_empty() {
                continue;
            }
            check_result(file, edits, old_name, new_name, symbol.is_fixture)?;
            let hash = hash(&file.text);
            rows.extend(edits.iter().map(|(at, (end, new))| file.row(*at..*end, new, &hash)));
        }
        let mut skipped = self.mentions(&files, &edited, symbol.is_fixture);
        if symbol.is_fixture {
            skipped.retain(|place| fixtures::may_be_one(&files, place));
            skipped.extend(self.open_asks());
        }
        Ok(Renamed { rows, skipped })
    }

    fn check_question(&self) -> Result<(), String> {
        let rename = self.rename;
        let Rename { old_name, new_name, .. } = rename;
        if is_keyword(new_name) {
            return Err(format!("\"{new_name}\" is a reserved word."));
        }
        if !is_name(new_name) {
            return Err(format!("\"{new_name}\" is not a valid name."));
        }
        if old_name == new_name {
            return Err(format!("\"{new_name}\" is already the name."));
        }
        let is_dunder = |name: &str| name.starts_with("__") && name.ends_with("__");
        if new_name.starts_with("__") && !is_dunder(new_name) {
            return Err(format!(
                "a class would read \"{new_name}\" as a name of its own, because it starts with two underscores."
            ));
        }
        if is_dunder(old_name) || old_name.starts_with("pytest_") {
            let who = if is_dunder(old_name) { "Python" } else { "pytest" };
            return Err(format!("{who} looks for \"{old_name}\" by this name."));
        }
        if rename.leaves_places_out() {
            return Err(
                "in Python, no files can be left out. Run it without --in-file, include_tests and include_re_exports."
                    .to_owned(),
            );
        }
        Ok(())
    }

    fn find_symbol(&self) -> Result<Symbol, String> {
        let Rename { old_name, define_in, define_line, kind, .. } = self.rename;
        let mut all = self.ask.list(
            "SELECT s.file_path, s.kind, s.name_line, s.scope_local_id, sc.kind, s.parent_name,
                    EXISTS (SELECT 1 FROM decorators d WHERE d.target_symbol_id = s.id
                            AND (d.name = 'fixture' OR d.name LIKE '%.fixture'))
             FROM symbols s
             JOIN files f ON f.path = s.file_path AND f.language = 'python'
             LEFT JOIN scopes sc
               ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
             WHERE s.name = ?1 AND s.file_path = COALESCE(?2, s.file_path)
               AND s.name_line = COALESCE(?3, s.name_line) AND s.kind = COALESCE(?4, s.kind)
             ORDER BY s.file_path, s.name_line",
            params![old_name, define_in, define_line, kind],
            |row| {
                let scope_kind: Option<String> = row.get(4)?;
                Ok(Symbol {
                    file: row.get(0)?,
                    kind: row.get(1)?,
                    line: row.get(2)?,
                    scope: row.get(3)?,
                    is_in_class: scope_kind.as_deref() == Some("class"),
                    parent: row.get(5)?,
                    is_fixture: row.get(6)?,
                })
            },
        );
        let place = |it: &Symbol| format!("{}:{} ({})", it.file, it.line, it.kind);
        if all.iter().all(|it| it.is_in_class) {
            return Err(match all.first() {
                Some(it) => format!(
                    "{}:{} is a {} of {}. codemap can't find every use of a class member, so it does not rename it.",
                    it.file,
                    it.line,
                    it.kind,
                    it.parent.as_deref().unwrap_or("a class")
                ),
                None => self.why_nothing_is_found(),
            });
        }
        all.retain(|it| !it.is_in_class);
        let first = &all[0];
        let is_one = |it: &Symbol| {
            module_of(&it.file) == module_of(&first.file)
                && (it.scope == first.scope || it.file != first.file)
        };
        if !all.iter().all(is_one) {
            let is_one_file = all.iter().all(|it| it.file == first.file);
            let list: Vec<String> = all.iter().take(5).map(place).collect();
            let more = if all.len() > 5 { ", …" } else { "" };
            let option = if is_one_file { "--define-line <line>" } else { "--define-in <file>" };
            return Err(format!(
                "\"{old_name}\" is defined more than once: {}{more}. Say which one with {option}.",
                list.join(", ")
            ));
        }
        Ok(all.swap_remove(0))
    }

    fn why_nothing_is_found(&self) -> String {
        let Rename { old_name, define_in, define_line, kind, .. } = self.rename;
        let what = kind.as_deref().unwrap_or("symbol");
        let file = define_in.as_ref().map_or_else(String::new, |file| format!(" in {file}"));
        let line = define_line.map_or_else(String::new, |line| format!(" on line {line}"));
        format!("no {what} named \"{old_name}\"{file}{line}.")
    }

    fn read_files(&self, has_variables: bool) -> Vec<File> {
        let Rename { old_name, .. } = self.rename;
        let paths =
            self.ask.texts("SELECT path FROM files WHERE language = 'python' ORDER BY path", []);
        let read = |path: String| {
            let text = read_text(self.root, &path)?;
            // A package can hand the name on without writing it.
            if !text.contains(&**old_name) && !text.contains("import *") {
                return None;
            }
            let places = read_places(&text, &path, has_variables);
            Some(File { lines: Lines::of(&text), places, path, text })
        };
        paths.into_par_iter().filter_map(read).collect()
    }

    fn find_module(&self, file: &str, name: &str) -> Option<String> {
        find_module(self.modules, file, name)
    }

    fn mentions(&self, files: &[File], edited: &Edited, is_fixture: bool) -> Vec<Place> {
        let mentions = Mentions {
            ask: self.ask,
            root: self.root,
            modules: self.modules,
            manifests: self.manifests,
            name: &self.rename.old_name,
            holders: &edited.holders,
        };
        let mut found = Vec::new();
        for (file, edits) in files.iter().zip(&edited.edits) {
            found.extend(mentions.in_file(&Look {
                path: &file.path,
                text: &file.text,
                lines: &file.lines,
                places: file.places.as_ref(),
                is_known: &|at| edits.contains_key(&at),
                is_related: !edits.is_empty() || is_fixture && fixtures::asks_by_text(file),
            }));
        }
        found.extend(mentions.in_manifests());
        found.sort_by(|a, b| (&a.file_path, a.line_start).cmp(&(&b.file_path, b.line_start)));
        found
    }
}

impl File {
    fn row(&self, place: std::ops::Range<usize>, new: &str, hash: &str) -> Row {
        let at = self.lines.position(count(place.start));
        let row = json!({
            "file_path": self.path,
            "line_start": at.line,
            "column_start": at.column,
            "before_pattern": &self.text[place],
            "after_pattern": new,
            "if_hash": hash,
        });
        match row {
            Value::Object(row) => row,
            _ => Row::new(),
        }
    }
}

fn read_places(text: &str, path: &str, has_variables: bool) -> Option<Places> {
    if has_variables { places_with_variables(text, path) } else { places(text, path) }
}

/// Reads the file as it would be. Each name has to belong to the same scope as before.
fn check_result(
    file: &File,
    edits: &follow::Edits,
    old_name: &str,
    new_name: &str,
    has_variables: bool,
) -> Result<(), String> {
    let Some(before) = &file.places else { return Ok(()) };
    let mut text = String::with_capacity(file.text.len());
    let mut done = 0;
    for (start, (end, new)) in edits {
        text.push_str(&file.text[done..*start]);
        text.push_str(new);
        done = *end;
    }
    text.push_str(&file.text[done..]);
    let taken = |at: usize| {
        format!(
            "\"{new_name}\" is already used at {}, so the rename would change what the code means. Choose another name.",
            file.place(at)
        )
    };
    let Some(after) = read_places(&text, &file.path, has_variables) else {
        return Err(format!("{} would have a syntax error.", file.path));
    };
    let expected = |name: &NameUse| {
        let is_edited = edits.contains_key(&name.place.start);
        if is_edited { new_name } else { &file.text[name.place.clone()] }
    };
    let mut new = after.names.iter();
    for name in &before.names {
        let is_same = new.next().is_some_and(|it| {
            it.scope == name.scope
                && it.is_bound == name.is_bound
                && text[it.place.clone()] == *expected(name)
        });
        if !is_same {
            // The first one that is different can stand behind the real reason.
            let own = before.names.iter().find(|it| file.text[it.place.clone()] == *new_name);
            return Err(taken(own.unwrap_or(name).place.start));
        }
    }
    let first = before.names.iter().find(|name| file.text[name.place.clone()] == *old_name);
    match (new.next(), first) {
        (Some(_), Some(first)) => Err(taken(first.place.start)),
        _ => Ok(()),
    }
}
