//! `const { fn } = require("./lib")`: a variable that has the name of the symbol
//! only because it comes out of its module.
//!
//! The recipe renames it as any other variable, to `{ fn: go }`. But `./lib` has
//! no `fn` any more, so `go` would be `undefined`.

use rustc_hash::FxHashSet;
use serde_json::Value;

use super::exports::Exports;
use super::skipped::InFile;
use super::{Rename, Site};
use crate::rows::Row;

type Place<'a> = (&'a str, u32, u32);

#[derive(Default)]
pub(crate) struct TakenOut<'a> {
    /// `{ fn }` that becomes `{ go }`.
    keys: FxHashSet<Place<'a>>,
    /// The variable and its uses, where nobody knows what the module has.
    uncertain: FxHashSet<Place<'a>>,
}

impl<'a> TakenOut<'a> {
    pub(crate) fn new(files: &'a [InFile], exports: &Exports) -> Result<Self, String> {
        let publishers: Vec<&String> =
            exports.definitions.iter().filter(|file| exports.publishes(file)).collect();
        let mut found = Self::default();
        for InFile { file, uses } in files {
            // Otherwise this variable is the symbol that is meant.
            if !publishers.iter().any(|other| *other != file) {
                continue;
            }
            for one in uses.iter().flatten() {
                let Some(variable) = one.variable else { continue };
                let place = (file.as_str(), one.line, one.column);
                if variable.is_certain {
                    if one.is_key {
                        found.keys.insert(place);
                    }
                    continue;
                }
                if variable.scope == 0 && publishers.contains(&file) {
                    return Err(format!(
                        "{file}:{} takes it out of a module that codemap can't follow, and exports it. Add --define-in with the file of the definition that you mean.",
                        one.line
                    ));
                }
                found.uncertain.insert(place);
            }
        }
        Ok(found)
    }

    /// The row as it has to be, or nothing if the place is left alone.
    pub(crate) fn correct(&self, row: &Row, rename: &Rename) -> Option<Row> {
        let site = Site::of(row)?;
        let place = (site.file, site.line, site.name_column(&rename.old_name));
        if self.uncertain.contains(&place) {
            return None;
        }
        let mut row = row.clone();
        if self.keys.contains(&place) {
            row.insert("after_pattern".to_owned(), Value::String(rename.new_name.clone()));
        }
        Some(row)
    }
}
