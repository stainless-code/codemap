use codemap_db::rusqlite::{self, params};
use codemap_impact::ENTRY_NAME;
use indexmap::IndexMap;
use rustc_hash::FxHashMap;

use super::{LostUse, Search, Users, read_grouped};
use crate::changes::Problem;
use crate::changes::compare::Side;
use crate::changes::nearest_test::is_test_by_name;
use crate::changes::unread::Sought;
use crate::sql::{list, rows};

impl Search<'_, '_> {
    /// Files that a changed one imported, and that nobody imports now.
    pub(super) fn find_files(&mut self) -> Result<Vec<LostUse>, Problem> {
        let (before, now) = (self.before, self.now);
        let imported: Vec<String> = rows(
            before.db,
            "SELECT DISTINCT d.to_path
             FROM json_each(?) changed CROSS JOIN dependencies d ON d.from_path = changed.value",
            [list(&self.old_paths)],
            |row| row.get(0),
        )?;
        let old_path: IndexMap<String, String> =
            imported.into_iter().map(|path| (self.place_now(&path, ""), path)).collect();
        let changed = self.new_paths.iter().filter(|path| !now.test_files.contains(**path));
        // Whatever a changed file imports has a use left.
        let present: Vec<String> = rows(
            now.db,
            "SELECT f.path FROM json_each(?) wanted CROSS JOIN files f ON f.path = wanted.value
             EXCEPT
             SELECT d.to_path FROM json_each(?) changed
             CROSS JOIN dependencies d ON d.from_path = changed.value",
            params![list(old_path.keys()), list(changed)],
            |row| row.get(0),
        )?;
        let importers_now = Importers::read(now, &present)?;
        let mut has_suite = now.db.prepare("SELECT 1 FROM test_suites WHERE file_path = ?")?;
        let mut unused = Vec::new();
        for path in present {
            let users = importers_now.of(now, &path);
            // A test runs on its own.
            if users.files.is_empty() && !is_test_by_name(&path) && !has_suite.exists([&path])? {
                unused.push((path, users));
            }
        }
        let olds: Vec<&String> = unused.iter().map(|(path, _)| &old_path[path]).collect();
        let importers_before = Importers::read(before, &olds)?;
        let entries: FxHashMap<String, Vec<String>> = read_grouped(
            now.db,
            &format!(
                "SELECT DISTINCT e.file_path, {ENTRY_NAME} AS entry
                 FROM json_each(?) w CROSS JOIN package_entries e ON e.file_path = w.value
                 WHERE e.kind = 'export' AND e.package_name IS NOT NULL
                 ORDER BY entry"
            ),
            list(unused.iter().map(|(path, _)| path)),
        )?;
        let mut lost = Vec::new();
        for (file_path, users) in unused {
            let used_before = importers_before.of(before, &old_path[&file_path]);
            if !used_before.are_lost(&users) {
                continue;
            }
            lost.push(LostUse {
                kind: "file".to_owned(),
                name: None,
                line_start: None,
                used_before,
                test_files: users.test_files,
                possible_uses: self.unread.search(&[Sought::file(&file_path)])?,
                package_entries: entries.get(&file_path).cloned().unwrap_or_default(),
                is_framework_entry: false,
                file_path,
            });
        }
        Ok(lost)
    }
}

struct Importers(FxHashMap<String, Vec<String>>);

impl Importers {
    fn read<T: serde::Serialize>(side: &Side, paths: &[T]) -> rusqlite::Result<Self> {
        let sql = format!(include_str!("importers.sql"), ENTRY_NAME = ENTRY_NAME);
        Ok(Self(read_grouped(side.db, &sql, list(paths))?))
    }

    fn of(&self, side: &Side, path: &str) -> Users {
        Users::new(side, self.0.get(path).cloned().unwrap_or_default())
    }
}
