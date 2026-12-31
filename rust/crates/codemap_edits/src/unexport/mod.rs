//! `remove-export-keyword`: takes the word `export` away from what nobody
//! imports. The code stays.

mod edits;
mod file;

use std::collections::BTreeMap;
use std::path::Path;

use codemap_impact::add_module_object_uses;
use codemap_js::{Allocator, Source, has_script_parts};
use codemap_modules::Modules;
use codemap_recipes::{Catalog, Values};
use rayon::prelude::*;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

use crate::ask::Ask;
use crate::module_names::augmented_modules;
use crate::recipe::read_rows;
use crate::rows::{Row, text};
use crate::sources::read_text;
use crate::{Place, Problem};
use edits::edits_of;
use file::{Exports, How};

pub(crate) const RECIPE: &str = "remove-export-keyword";

/// The recipe that knows who imports what.
const KNOWS: &str = "unimported-exports";

pub(crate) struct Unexport<'a> {
    pub(crate) db: &'a Connection,
    pub(crate) root: &'a Path,
    pub(crate) modules: &'a dyn Fn() -> &'a Modules,
}

#[derive(Default)]
pub(crate) struct Unexported {
    pub(crate) rows: Vec<Row>,
    pub(crate) left_alone: Vec<Place>,
}

/// An export that nobody imports.
struct Unimported {
    /// Why it stays an export.
    reason: Option<String>,
    is_used_in_file: bool,
}

/// By file and name.
type Found = BTreeMap<String, Names>;
type Names = BTreeMap<String, Unimported>;

impl Unexport<'_> {
    /// `rows` are the exports that the recipe has chosen, and say whether those
    /// count that only tests import.
    pub(crate) fn run(&self, rows: &[Row]) -> Result<Unexported, Problem> {
        let Some(first) = rows.first() else { return Ok(Unexported::default()) };
        let takes_tested = first.get("edit_include_test_only") == Some(&1.into());
        let chosen: FxHashSet<(&str, &str)> = rows
            .iter()
            .filter_map(|row| Some((text(row, "file_path")?, text(row, "name")?)))
            .collect();
        let mut found = self.unimported(!takes_tested)?;
        if !takes_tested {
            for (file, names) in self.unimported(false)? {
                let known = found.entry(file).or_default();
                for (name, unimported) in names {
                    let reason = Some("only tests import it".to_owned());
                    known.entry(name).or_insert(Unimported { reason, ..unimported });
                }
            }
        }
        for (file, names) in &mut found {
            names.retain(|name, _| chosen.contains(&(&**file, &**name)));
        }
        found.retain(|_, names| !names.is_empty());

        let ask = Ask::new(self.db);
        let augmented = augmented_modules(&ask, self.root, (self.modules)());
        ask.finish()?;
        let modules = (self.modules)();
        let files: Vec<_> = found
            .into_iter()
            .filter(|(file, _)| !has_script_parts(file))
            .map(|(file, names)| {
                let has_strict_locals = modules.refuses_unused_locals(&file);
                let is_augmented = augmented.contains(&file);
                (file, names, has_strict_locals, is_augmented)
            })
            .collect();
        let done: Vec<Unexported> = files
            .into_par_iter()
            .filter_map(|(file, names, has_strict_locals, is_augmented)| {
                look_into(self.root, &file, &names, has_strict_locals, is_augmented)
            })
            .collect();
        let mut all = Unexported::default();
        for one in done {
            all.rows.extend(one.rows);
            all.left_alone.extend(one.left_alone);
        }
        Ok(all)
    }

    fn unimported(&self, count_test_imports: bool) -> Result<Found, Problem> {
        add_module_object_uses(self.db)?;
        let recipe = Catalog::default().find(KNOWS).expect("codemap brings it");
        let mut params = Values::new();
        params.insert("row_limit".to_owned(), (-1).into());
        params.insert("count_test_imports".to_owned(), count_test_imports.into());
        params.insert("include_uncertain".to_owned(), true.into());
        let values = recipe.resolve(&params, Some(self.root)).map_err(Problem::Refused)?.0;
        let mut found = Found::new();
        for row in read_rows(self.db, &recipe.sql, &values)? {
            if !matches!(row.get("re_export_source"), None | Some(Value::Null))
                || text(&row, "kind") == Some("re-export")
            {
                continue;
            }
            let reason = why_it_stays(&row);
            let (Some(file), Some(name)) = (text(&row, "file_path"), text(&row, "name")) else {
                continue;
            };
            let is_used_in_file = text(&row, "why") == Some("only_in_own_file");
            let unimported = Unimported { reason, is_used_in_file };
            found.entry(file.to_owned()).or_default().insert(name.to_owned(), unimported);
        }
        Ok(found)
    }
}

/// Nothing if certainly nobody outside of the file uses it.
fn why_it_stays(row: &Row) -> Option<String> {
    let reason = match text(row, "exported_by") {
        Some("entry file") => "a tool or a framework loads a file that exports it",
        Some("public package") => "the package offers it",
        Some(_) => "a file that a package.json names exports it",
        None if matches!(text(row, "used"), Some("no" | "in_own_file")) => return None,
        None => {
            let place = text(row, "seen_at").unwrap_or("something");
            return Some(match text(row, "why").unwrap_or_default() {
                "file_not_imported" => {
                    "nobody imports the file, so something may load it by its name".to_owned()
                }
                "handed_on" => format!("{place} hands on the whole module"),
                "import_leads_nowhere" => {
                    "an import that codemap can't follow takes this name".to_owned()
                }
                "loaded_by_computed_name" => {
                    format!("{place} may load the file by a name that it puts together")
                }
                "named_in_text" => format!("{place} names it"),
                "not_followed" => format!("{place} may take it, and codemap can't follow that"),
                "passed_on" => format!("{place} passes it on"),
                "syntax_error" => "the file has a syntax error".to_owned(),
                "test_data" => "it is in a folder with test data".to_owned(),
                why => format!("something may use it (`{why}` in `{KNOWS}`)"),
            });
        }
    };
    Some(reason.to_owned())
}

fn look_into(
    root: &Path,
    path: &str,
    names: &Names,
    has_strict_locals: bool,
    is_augmented: bool,
) -> Option<Unexported> {
    let text = read_text(root, path)?;
    let arena = Allocator::default();
    let source = Source::read(&arena, path, &text)?;
    let exports = Exports::of(&source);
    let mut reasons: FxHashMap<usize, String> = FxHashMap::default();
    let mut removed: FxHashSet<usize> = FxHashSet::default();
    let is_declaration = path.contains(".d.");
    for (at, export) in exports.own.iter().enumerate() {
        let Some(unimported) = names.get(&export.name) else { continue };
        let reason = if source.has_errors {
            Some("the file has a syntax error".to_owned())
        } else if is_declaration {
            Some("it is a file of declarations".to_owned())
        } else if let Some(reason) = &unimported.reason {
            Some(reason.clone())
        } else if is_augmented {
            Some("another file adds something to this module".to_owned())
        } else if exports.is_merged(&export.local) {
            Some("it is declared more than once".to_owned())
        } else if has_strict_locals && !unimported.is_used_in_file {
            Some("nothing uses it, which noUnusedLocals forbids. Delete it instead".to_owned())
        } else {
            None
        };
        match reason {
            Some(reason) => drop(reasons.insert(at, reason)),
            None => drop(removed.insert(at)),
        }
    }
    for at in exports.keep_shown(&mut removed) {
        reasons.insert(at, "the type of another export needs it".to_owned());
    }
    // One word can be for several names.
    for (at, export) in exports.own.iter().enumerate() {
        let How::Keyword { names, .. } = &export.how else { continue };
        let stays = |name: &&String| {
            exports.own.iter().enumerate().any(|(other, export)| {
                export.name == **name
                    && matches!(export.how, How::Keyword { .. })
                    && !removed.contains(&other)
            })
        };
        if removed.contains(&at)
            && let Some(other) = names.iter().filter(|name| **name != export.name).find(stays)
        {
            reasons.insert(at, format!("it shares its `export` with {other}"));
        }
    }
    removed.retain(|at| !reasons.contains_key(at));

    let line_of = |export: &file::Export| match &export.how {
        How::Keyword { statement, .. } => source.lines.line(statement.start),
        How::List { list, at } => source.lines.line(exports.lists[*list].names[*at].start),
    };
    let left_alone = reasons.into_iter().map(|(at, reason)| Place {
        file_path: path.to_owned(),
        line_start: line_of(&exports.own[at]).into(),
        reason: Some(format!("{}: {reason}", exports.own[at].name)),
    });
    let mut left_alone: Vec<Place> = left_alone.collect();
    left_alone.sort_by(|a, b| (a.line_start, &a.reason).cmp(&(b.line_start, &b.reason)));
    Some(Unexported { rows: edits_of(path, &source, &exports, &removed), left_alone })
}
