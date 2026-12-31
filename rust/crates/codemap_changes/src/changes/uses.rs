//! Who uses a declaration, in this change and outside of it.

use codemap_db::rusqlite::{self, Connection};
use codemap_impact::{CALLS_ON_UNKNOWN_CLASS, NOT_IMPORT_OR_EXPORT};
use codemap_impact::{ClassMembers, Place, find_module_object_uses};
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::compare::Side;
use super::open_aliases::OpenAliases;
use crate::sql::{list, rows};

#[derive(Clone, Debug, Default, Deserialize, JsonSchema, Serialize)]
pub struct Uses {
    /// The first in each file, those outside of the change first. Without tests.
    pub places: Vec<Place>,
    pub test_files: Vec<String>,
    pub files_outside_change: usize,
    /// Members above it whose calls count too.
    pub through: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct FoundUses {
    pub(crate) uses: Uses,
    pub(crate) used_directly_in: FxHashSet<String>,
    pub(crate) possible_uses: Vec<Place>,
    /// Imports that lead nowhere, if some of the possible uses go through them.
    pub(crate) open_aliases: IndexSet<String>,
}

/// What `find_uses` has to know of a declaration.
pub(crate) trait Used {
    fn ids(&self) -> &[i64];
    fn name(&self) -> &str;
    fn file_path(&self) -> &str;
    fn is_member(&self) -> bool;
    fn has_line(&self, path: &str, line: u32) -> bool;
}

/// One answer for each declaration, in the same order.
pub(crate) fn find_uses(
    side: &Side,
    declarations: &[&dyn Used],
    changed: &IndexSet<String>,
    aliases: &OpenAliases,
) -> rusqlite::Result<Vec<FoundUses>> {
    let db = side.db;
    let members = ClassMembers::new(db);
    let mut used_as: IndexMap<i64, Vec<usize>> = IndexMap::new();
    let mut found: Vec<FoundUses> = Vec::with_capacity(declarations.len());
    for (at, declaration) in declarations.iter().enumerate() {
        for id in declaration.ids() {
            used_as.entry(*id).or_default().push(at);
        }
        let mut through = IndexSet::new();
        if declaration.is_member() {
            for id in declaration.ids() {
                for base in members.replaced_by(declaration.file_path(), *id)?.members {
                    used_as.entry(base.id).or_default().push(at);
                    let parent = base.parent_name.unwrap_or_default();
                    through.insert(format!("{parent}.{}", base.name));
                }
            }
        }
        let uses = Uses { through: through.into_iter().collect(), ..Uses::default() };
        found.push(FoundUses { uses, ..FoundUses::default() });
    }

    let ids: Vec<i64> = used_as.keys().copied().collect();
    let from_modules = find_module_object_uses(db, &ids)?;
    let mut seen: FxHashSet<(usize, String)> = FxHashSet::default();
    let mut first_in_file = |id: i64, place: &Place| -> Vec<usize> {
        let used = used_as.get(&id).into_iter().flatten().copied();
        used.filter(|at| {
            !declarations[*at].has_line(&place.file_path, place.line_start)
                && seen.insert((*at, place.file_path.clone()))
        })
        .collect()
    };
    let through_modules = from_modules
        .uses
        .iter()
        .map(|found| (found.symbol_id, &found.place.file_path, found.place.line_start));
    let sql = format!(include_str!("uses.sql"), NOT_IMPORT_OR_EXPORT = NOT_IMPORT_OR_EXPORT);
    let known = rows(db, &sql, [list(&ids), list(through_modules)], |row| {
        Ok((row.get::<_, i64>(0)?, Place { file_path: row.get(1)?, line_start: row.get(2)? }))
    })?;
    for (id, place) in known {
        for at in used_as.get(&id).into_iter().flatten() {
            let declaration = declarations[*at];
            if declaration.ids().contains(&id)
                && !declaration.has_line(&place.file_path, place.line_start)
            {
                found[*at].used_directly_in.insert(place.file_path.clone());
            }
        }
        for at in first_in_file(id, &place) {
            let uses = &mut found[at].uses;
            if side.test_files.contains(&place.file_path) {
                uses.test_files.push(place.file_path.clone());
            } else {
                uses.places.push(place.clone());
            }
        }
    }
    let mut unclear = from_modules.unclear;
    unclear.sort_by(|a, b| {
        js::compare(&a.place.file_path, &b.place.file_path)
            .then(a.place.line_start.cmp(&b.place.line_start))
    });
    for unclear in unclear {
        for at in first_in_file(unclear.symbol_id, &unclear.place) {
            found[at].possible_uses.push(unclear.place.clone());
        }
    }

    let names = declarations.iter().filter(|one| one.is_member()).map(|one| member_name(*one));
    let mut on_unknown_class = find_calls_on_unknown_class(db, names.collect())?;
    for (declaration, found) in declarations.iter().zip(&mut found) {
        if declaration.is_member() {
            found.possible_uses =
                on_unknown_class.get_mut(member_name(*declaration)).cloned().unwrap_or_default();
        } else {
            let name = Some(declaration.name());
            for (place, alias) in aliases.uses_of(db, declaration.file_path(), name)? {
                found.possible_uses.push(place);
                found.open_aliases.insert(alias);
            }
        }
        let is_outside = |path: &str| !changed.contains(path);
        let uses = &mut found.uses;
        // Both sorts keep the order otherwise.
        uses.places.sort_by_key(|place| !is_outside(&place.file_path));
        uses.test_files.sort_by_key(|path| is_outside(path));
        uses.files_outside_change =
            uses.places.iter().filter(|place| is_outside(&place.file_path)).count();
    }
    Ok(found)
}

fn member_name(declaration: &dyn Used) -> &str {
    let name = declaration.name();
    name.rsplit_once('.').map_or(name, |(_, name)| name)
}

fn find_calls_on_unknown_class(
    db: &Connection,
    names: IndexSet<&str>,
) -> rusqlite::Result<FxHashMap<String, Vec<Place>>> {
    let mut calls: FxHashMap<String, Vec<Place>> = FxHashMap::default();
    if names.is_empty() {
        return Ok(calls);
    }
    let sql = format!(
        "SELECT DISTINCT r.name, c.id, c.file_path, c.line_start
         {CALLS_ON_UNKNOWN_CLASS}
         ORDER BY c.file_path, c.line_start"
    );
    let found = rows(db, &sql, [list(names)], |row| {
        Ok((row.get(0)?, Place { file_path: row.get(2)?, line_start: row.get(3)? }))
    })?;
    for (name, place) in found {
        calls.entry(name).or_default().push(place);
    }
    Ok(calls)
}
