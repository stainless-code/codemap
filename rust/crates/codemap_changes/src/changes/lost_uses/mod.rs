//! Files and exports that nobody uses any more since this change.

mod exports;
mod files;

use codemap_commits::ChangedFile;
use codemap_db::rusqlite::{self, Connection};
use codemap_impact::Place;
use codemap_modules::Modules;
use codemap_text::js;
use indexmap::IndexSet;
use rustc_hash::{FxHashMap, FxHashSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::Problem;
use super::compare::{Change, Side};
use super::open_aliases::OpenAliases;
use super::unread::Unread;
use crate::sql::{list, rows};

#[derive(Clone, Debug, Default, Deserialize, JsonSchema, Serialize)]
pub struct Users {
    pub files: Vec<String>,
    pub test_files: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct LostUse {
    pub kind: String,
    /// Nothing for a whole file.
    pub name: Option<String>,
    pub file_path: String,
    pub line_start: Option<u32>,
    pub used_before: Users,
    /// Tests that still use it.
    pub test_files: Vec<String>,
    pub possible_uses: Vec<Place>,
    pub package_entries: Vec<String>,
    pub is_framework_entry: bool,
}

/// An export by its file and its name.
type Export = (String, String);

struct Search<'a, 'u> {
    before: &'a Side<'a>,
    now: &'a Side<'a>,
    modules: &'a Modules,
    unread: &'a mut Unread<'u>,
    old_paths: Vec<&'a str>,
    new_paths: Vec<&'a str>,
    path_now: FxHashMap<&'a str, Option<&'a str>>,
    moved_to: FxHashMap<(&'a str, &'a str), &'a str>,
}

pub(crate) fn find_lost_uses(
    before: &Side,
    now: &Side,
    modules: &Modules,
    files: &[ChangedFile],
    changes: &[Change],
    unread: &mut Unread,
) -> Result<Vec<LostUse>, Problem> {
    let moved = changes.iter().filter_map(|change| {
        let (old, now) = (change.before.as_ref()?, change.after.as_ref()?);
        Some(((&*old.file_path, &*old.name), &*now.file_path))
    });
    let paths =
        files.iter().filter_map(|file| Some((file.before.as_deref()?, file.after.as_deref())));
    let mut search = Search {
        before,
        now,
        modules,
        unread,
        old_paths: files.iter().filter_map(|file| file.before.as_deref()).collect(),
        new_paths: files.iter().filter_map(|file| file.after.as_deref()).collect(),
        path_now: paths.collect(),
        moved_to: moved.collect(),
    };
    let lost_files = search.find_files()?;
    let tests_of_file: FxHashMap<&str, usize> =
        lost_files.iter().map(|lost| (&*lost.file_path, lost.test_files.len())).collect();
    let mut exports = search.find_exports()?;
    // Whoever reads that a file isn't used needs no list of its exports, unless
    // tests use the file and not the export.
    exports.retain(|lost| match tests_of_file.get(&*lost.file_path) {
        None => true,
        Some(tests) => *tests > 0 && lost.test_files.is_empty(),
    });
    let mut lost = lost_files;
    lost.extend(exports);
    if lost.is_empty() {
        return Ok(lost);
    }
    let framework_entries = read_framework_entries(now.db, &lost)?;
    let files = lost.iter().map(|lost| lost.file_path.clone()).collect();
    let aliases = OpenAliases::read(now.db, modules, &files)?;
    for lost in &mut lost {
        let may_use = aliases.uses_of(now.db, &lost.file_path, lost.name.as_deref())?;
        lost.possible_uses.extend(may_use.into_iter().map(|(place, _)| place));
        keep_first_in_each_file(&mut lost.possible_uses);
        lost.is_framework_entry = framework_entries.contains(&lost.file_path);
    }
    lost.sort_by(|a, b| {
        let name = |lost: &LostUse| lost.name.clone().unwrap_or_default();
        js::compare(&a.file_path, &b.file_path)
            .then(a.line_start.unwrap_or(0).cmp(&b.line_start.unwrap_or(0)))
            .then_with(|| js::compare(&name(a), &name(b)))
    });
    Ok(lost)
}

impl Search<'_, '_> {
    /// Where an export or a file of the base is now.
    fn place_now(&self, path: &str, name: &str) -> String {
        let moved = self.moved_to.get(&(path, name)).copied();
        let place = moved.or_else(|| self.path_now.get(path).copied().flatten());
        place.unwrap_or(path).to_owned()
    }
}

impl Users {
    fn new(side: &Side, paths: impl IntoIterator<Item = String>) -> Self {
        let paths: IndexSet<String> = paths.into_iter().collect();
        let (mut test_files, mut files): (Vec<_>, Vec<_>) =
            paths.into_iter().partition(|path| side.test_files.contains(path));
        test_files.sort_unstable_by(|a, b| js::compare(a, b));
        files.sort_unstable_by(|a, b| js::compare(a, b));
        Self { files, test_files }
    }

    /// Whether these were all, and `now` are those that are left.
    fn are_lost(&self, now: &Self) -> bool {
        now.files.is_empty()
            && (!self.files.is_empty() || !self.test_files.is_empty() && now.test_files.is_empty())
    }
}

fn keep_first_in_each_file(places: &mut Vec<Place>) {
    places.sort_by(|a, b| {
        js::compare(&a.file_path, &b.file_path).then(a.line_start.cmp(&b.line_start))
    });
    places.dedup_by(|next, kept| next.file_path == kept.file_path);
}

fn read_framework_entries(
    db: &Connection,
    lost: &[LostUse],
) -> rusqlite::Result<FxHashSet<String>> {
    let paths = lost.iter().map(|lost| &lost.file_path);
    let entries = rows(
        db,
        "SELECT path FROM framework_entry_files WHERE path IN (SELECT value FROM json_each(?))",
        [list(paths)],
        |row| row.get(0),
    )?;
    Ok(entries.into_iter().collect())
}

/// The second column of a query, by the first.
fn read_grouped<K, V>(
    db: &Connection,
    sql: &str,
    wanted: String,
) -> rusqlite::Result<FxHashMap<K, Vec<V>>>
where
    K: rusqlite::types::FromSql + Eq + std::hash::Hash,
    V: rusqlite::types::FromSql,
{
    let mut groups: FxHashMap<K, Vec<V>> = FxHashMap::default();
    for (key, value) in rows(db, sql, [wanted], |row| Ok((row.get(0)?, row.get(1)?)))? {
        groups.entry(key).or_default().push(value);
    }
    Ok(groups)
}
