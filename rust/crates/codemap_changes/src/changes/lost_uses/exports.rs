use codemap_db::rusqlite::{self, Connection, params};
use codemap_impact::Place;
use codemap_impact::{ENTRY_NAME, NAMESPACES, NOT_IMPORT_OR_EXPORT, OFFERS};
use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};

use super::{Export, LostUse, Search, Users, read_grouped};
use crate::changes::Problem;
use crate::changes::compare::Side;
use crate::changes::exports::PackageEntries;
use crate::changes::open_aliases::OpenAliases;
use crate::changes::unread::Sought;
use crate::changes::uses::{Used, Uses, find_uses};
use crate::sql::{list, rows};

/// The name of all exports together.
const WHOLE_MODULE: &str = "*";

/// The symbols of an export, more than one with overloads.
#[derive(Clone)]
struct Declared {
    ids: Vec<i64>,
    name: String,
    file_path: String,
    kind: String,
    line_start: u32,
    ranges: Vec<(u32, u32)>,
}

impl Used for Declared {
    fn ids(&self) -> &[i64] {
        &self.ids
    }

    fn name(&self) -> &str {
        &self.name
    }

    fn file_path(&self) -> &str {
        &self.file_path
    }

    fn is_member(&self) -> bool {
        false
    }

    fn has_line(&self, path: &str, line: u32) -> bool {
        self.file_path == path
            && self.ranges.iter().any(|(start, end)| (*start..=*end).contains(&line))
    }
}

struct Unused {
    old: Export,
    declared: Declared,
    test_files: Vec<String>,
    possible_uses: Vec<Place>,
}

impl Search<'_, '_> {
    /// Exports that a changed file used, and that nobody uses now.
    pub(super) fn find_exports(&mut self) -> Result<Vec<LostUse>, Problem> {
        let (before, now) = (self.before, self.now);
        let taken = format!(include_str!("taken.sql"), ENTRY_NAME = ENTRY_NAME);
        let declared = format!(include_str!("declared.sql"), NAMESPACES = NAMESPACES);
        let in_own_file = format!(
            include_str!("used_in_own_file.sql"),
            NOT_IMPORT_OR_EXPORT = NOT_IMPORT_OR_EXPORT
        );
        let gone = self.read_gone(&taken)?;
        let mut used_before =
            read_exports(before.db, &declared, params![list(gone), list(&self.old_paths)])?;
        used_before.extend(self.read_gone(&in_own_file)?);
        let old_places: IndexMap<Export, Export> =
            used_before.into_iter().map(|used| (self.placed(&used), used)).collect();
        let candidates = read_declared(now.db, old_places.keys())?;

        let unused = self.find_unused(&old_places, candidates)?;
        let olds = read_declared(before.db, unused.iter().map(|unused| &unused.old))?;
        let old_uses =
            find_uses(before, &used(olds.values()), &IndexSet::new(), &OpenAliases::default())?;
        let old_uses: FxHashMap<&Export, Uses> =
            olds.keys().zip(old_uses.into_iter().map(|found| found.uses)).collect();
        let old_imports = Imports::read(before.db, olds.values())?;
        let mut lost: Vec<(Unused, Users)> = Vec::new();
        for unused in unused {
            let Some(old) = olds.get(&unused.old) else { continue };
            let files = paths_of(&old_uses[&unused.old]).chain(old_imports.of(old));
            let used_before = Users::new(before, files);
            let left = Users { files: Vec::new(), test_files: unused.test_files.clone() };
            if used_before.are_lost(&left) {
                lost.push((unused, used_before));
            }
        }
        if lost.is_empty() { Ok(Vec::new()) } else { self.describe(lost) }
    }

    /// The exports that `sql` finds for the old files, but not for the new ones.
    /// A test that stays doesn't hide that all others are gone.
    fn read_gone(&self, sql: &str) -> rusqlite::Result<Vec<Export>> {
        let read = |side: &Side, paths: &[&str], in_tests: bool| {
            let paths = paths.iter().filter(|path| side.test_files.contains(**path) == in_tests);
            read_exports(side.db, sql, [list(paths)])
        };
        let mut left: FxHashSet<Export> = FxHashSet::default();
        let mut gone = Vec::new();
        for in_tests in [false, true] {
            left.extend(read(self.now, &self.new_paths, in_tests)?);
            gone.extend(
                read(self.before, &self.old_paths, in_tests)?
                    .into_iter()
                    .filter(|used| used.1 == WHOLE_MODULE || !left.contains(&self.placed(used))),
            );
        }
        Ok(gone)
    }

    fn placed(&self, (path, name): &Export) -> Export {
        (self.place_now(path, name), name.clone())
    }

    fn find_unused(
        &self,
        old_places: &IndexMap<Export, Export>,
        candidates: IndexMap<Export, Declared>,
    ) -> rusqlite::Result<Vec<Unused>> {
        let now = self.now;
        let imports = Imports::read(now.db, candidates.values())?;
        let not_imported: Vec<(Export, Declared, Vec<String>)> = candidates
            .into_iter()
            .map(|(place, declared)| {
                let importers: Vec<String> = imports.of(&declared).collect();
                (old_places[&place].clone(), declared, importers)
            })
            .filter(|(.., importers)| importers.iter().all(|path| now.test_files.contains(path)))
            .collect();
        if not_imported.is_empty() {
            return Ok(Vec::new());
        }
        let uses = find_uses(
            now,
            &used(not_imported.iter().map(|(_, one, _)| one)),
            &IndexSet::new(),
            &OpenAliases::default(),
        )?;
        let unused = not_imported.into_iter().zip(uses).filter_map(|(one, found)| {
            let (old, declared, importers) = one;
            let users = Users::new(now, paths_of(&found.uses).chain(importers));
            users.files.is_empty().then_some(Unused {
                old,
                declared,
                test_files: users.test_files,
                possible_uses: found.possible_uses,
            })
        });
        Ok(unused.collect())
    }

    fn describe(&mut self, lost: Vec<(Unused, Users)>) -> Result<Vec<LostUse>, Problem> {
        let db = self.now.db;
        let ids: Vec<i64> =
            lost.iter().flat_map(|(unused, _)| &unused.declared.ids).copied().collect();
        let entries = PackageEntries::read(db, &ids)?;
        let names: FxHashMap<i64, Vec<String>> =
            read_grouped(db, &format!("{OFFERS} SELECT id, name FROM offers"), list(&ids))?;
        let unclear = self.read_unclear(&ids)?;
        let mut described = Vec::new();
        for (unused, used_before) in lost {
            let Unused { declared, test_files, mut possible_uses, .. } = unused;
            let Declared { ids, name, file_path, kind, line_start, .. } = declared;
            possible_uses.extend(ids.iter().filter_map(|id| unclear.get(id)).flatten().cloned());
            let sought: Vec<Sought> = ids
                .iter()
                .filter_map(|id| names.get(id))
                .flatten()
                .map(|name| match &**name {
                    "default" => Sought::file(&file_path),
                    name => Sought::word(name),
                })
                .collect();
            possible_uses.extend(self.unread.search(&sought)?);
            described.push(LostUse {
                kind,
                name: Some(name),
                file_path,
                line_start: Some(line_start),
                used_before,
                test_files,
                possible_uses,
                package_entries: entries.of(&ids),
                is_framework_entry: false,
            });
        }
        Ok(described)
    }

    /// Imports of the same name that lead to no file, and types that nobody
    /// declares.
    fn read_unclear(&self, ids: &[i64]) -> rusqlite::Result<FxHashMap<i64, Vec<Place>>> {
        let sql = format!(include_str!("unclear.sql"), OFFERS = OFFERS);
        let found = rows(self.now.db, &sql, [list(ids)], |row| {
            let place = Place { file_path: row.get(2)?, line_start: row.get(3)? };
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?, place))
        })?;
        let mut unclear: FxHashMap<i64, Vec<Place>> = FxHashMap::default();
        for (id, source, place) in found {
            let is_library =
                source.is_some_and(|source| self.modules.is_library(&place.file_path, &source));
            if !is_library {
                unclear.entry(id).or_default().push(place);
            }
        }
        Ok(unclear)
    }
}

fn used<'a>(declared: impl Iterator<Item = &'a Declared>) -> Vec<&'a dyn Used> {
    declared.map(|declared| declared as &dyn Used).collect()
}

fn paths_of(uses: &Uses) -> impl Iterator<Item = String> + use<> {
    let places = uses.places.iter().map(|place| place.file_path.clone());
    places.chain(uses.test_files.iter().cloned()).collect::<Vec<_>>().into_iter()
}

fn read_exports(
    db: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> rusqlite::Result<Vec<Export>> {
    rows(db, sql, params, |row| Ok((row.get(0)?, row.get(1)?)))
}

fn read_declared<'a>(
    db: &Connection,
    wanted: impl Iterator<Item = &'a Export>,
) -> rusqlite::Result<IndexMap<Export, Declared>> {
    let parts = rows(db, include_str!("exports.sql"), [list(wanted)], |row| {
        let line_start = row.get("line_start")?;
        Ok(Declared {
            ids: vec![row.get("id")?],
            name: row.get("name")?,
            file_path: row.get("file_path")?,
            kind: row.get("kind")?,
            line_start,
            ranges: vec![(line_start, row.get("line_end")?)],
        })
    })?;
    let mut declared: IndexMap<Export, Declared> = IndexMap::new();
    for part in parts {
        let export = (part.file_path.clone(), part.name.clone());
        if let Some(known) = declared.get_mut(&export) {
            known.ids.extend(part.ids);
            known.ranges.extend(part.ranges);
        } else {
            declared.insert(export, part);
        }
    }
    Ok(declared)
}

/// Files that import a name without passing it on.
struct Imports(FxHashMap<i64, Vec<String>>);

impl Imports {
    fn read<'a>(
        db: &Connection,
        declared: impl Iterator<Item = &'a Declared>,
    ) -> rusqlite::Result<Self> {
        let sql = format!(include_str!("imports.sql"), OFFERS = OFFERS);
        Ok(Self(read_grouped(db, &sql, list(declared.flat_map(|declared| &declared.ids)))?))
    }

    fn of(&self, declared: &Declared) -> impl Iterator<Item = String> + use<> {
        let files = declared.ids.iter().filter_map(|id| self.0.get(id)).flatten().cloned();
        files.collect::<Vec<_>>().into_iter()
    }
}
