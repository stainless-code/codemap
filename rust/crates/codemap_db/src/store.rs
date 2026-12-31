use rusqlite::{Connection, Statement};

use crate::insert::{Ids, Insert, bind};
use crate::rows::{Rows, Table};

/// Writes what single files hold. Create one for all files: it keeps the
/// prepared statements.
pub struct FileStore<'db> {
    db: &'db Connection,
    /// By number of the table.
    inserts: Vec<Insert<'db>>,
    ids: Ids,
    number: Statement<'db>,
    replacing: Option<Replacing<'db>>,
}

/// For files that the index already has.
struct Replacing<'db> {
    file: Statement<'db>,
    symbol: Statement<'db>,
    /// Deletes those that aren't kept.
    symbols: Statement<'db>,
    clear: Vec<Statement<'db>>,
}

/// They are written for the whole project at once. The history of a file stays
/// true when its content changes, and its number stays too.
const OTHER_TABLES: &str = "'symbols', 'file_numbers', 're_export_chains', 'module_cycles', 'package_entries', \
     'declared_packages', 'file_churn'";

impl<'db> FileStore<'db> {
    pub fn new(db: &'db Connection) -> rusqlite::Result<Self> {
        let inserts = Table::ALL
            .iter()
            .map(|table| Insert::new(db, table.name(), table.columns()))
            .collect::<Result<Vec<_>, _>>()?;
        let ids = Ids { first: vec![0; inserts.len()], ..Ids::default() };
        let number = db.prepare("SELECT id FROM file_numbers WHERE path = ?")?;
        Ok(Self { db, inserts, ids, number, replacing: None })
    }

    /// A file that the index doesn't have.
    pub fn add(&mut self, rows: &Rows) -> rusqlite::Result<()> {
        self.ids.symbols.clear();
        self.add_all_but(rows, &[])
    }

    /// Puts the rows in the place of those that the file has. `kept` has an id
    /// for each symbol that is still the same for other files, so that what
    /// leads to it stays.
    pub fn replace(
        &mut self,
        path: &str,
        rows: &Rows,
        kept: &[Option<i64>],
    ) -> rusqlite::Result<()> {
        let mut replacing = match self.replacing.take() {
            Some(replacing) => replacing,
            None => Replacing::new(self.db)?,
        };
        let replaced = self.replace_with(&mut replacing, path, rows, kept);
        self.replacing = Some(replacing);
        replaced
    }

    fn replace_with(
        &mut self,
        replacing: &mut Replacing,
        path: &str,
        rows: &Rows,
        kept: &[Option<i64>],
    ) -> rusqlite::Result<()> {
        for clear in &mut replacing.clear {
            clear.execute([path])?;
        }
        let kept_ids: Vec<i64> = kept.iter().flatten().copied().collect();
        replacing.symbols.execute([path, &serde_json::Value::from(kept_ids).to_string()])?;

        let symbols = &mut self.inserts[Table::Symbols as usize];
        let mut next = symbols.next_id();
        self.ids.symbols = kept
            .iter()
            .map(|kept| {
                kept.unwrap_or_else(|| {
                    next += 1;
                    next - 1
                })
            })
            .collect();
        symbols.skip(next - symbols.next_id());

        for cells in rows.cells_of(Table::Files) {
            for (place, cell) in (1..).zip(cells) {
                bind(&mut replacing.file, place, *cell, &rows.texts, &self.ids)?;
            }
            replacing.file.raw_execute()?;
        }
        for (cells, id) in rows.cells_of(Table::Symbols).zip(&self.ids.symbols) {
            replacing.symbol.raw_bind_parameter(1, id)?;
            for (place, cell) in (2..).zip(cells) {
                bind(&mut replacing.symbol, place, *cell, &rows.texts, &self.ids)?;
            }
            replacing.symbol.raw_execute()?;
        }
        self.add_all_but(rows, &[Table::Files, Table::Symbols])
    }

    fn add_all_but(&mut self, rows: &Rows, done: &[Table]) -> rusqlite::Result<()> {
        let mut start = 0;
        for &(table, end) in &rows.tables {
            if !done.contains(&table) {
                let insert = &mut self.inserts[table as usize];
                self.ids.first[table as usize] = insert.next_id();
                insert.cells(&rows.cells[start..end], &rows.texts, &self.ids)?;
            }
            if table == Table::Files {
                let [path] = rows.read(table, ["path"]).next().expect("the row of the file");
                self.ids.file = self.number.query_row([path.text()], |row| row.get(0))?;
            }
            start = end;
        }
        Ok(())
    }
}

impl<'db> Replacing<'db> {
    fn new(db: &'db Connection) -> rusqlite::Result<Self> {
        let clear = db
            .prepare(&format!(
                "SELECT DISTINCT format('DELETE FROM main.\"%w\" WHERE \"%w\" = %s', t.name, k.\"from\",
                   iif(k.\"table\" = 'files', '?', '(SELECT id FROM file_numbers WHERE path = ?)'))
                 FROM sqlite_schema t, pragma_foreign_key_list(t.name, 'main') k
                 WHERE t.type = 'table' AND k.\"table\" IN ('files', 'file_numbers')
                   AND k.on_delete = 'CASCADE' AND t.name NOT IN ({OTHER_TABLES})"
            ))?
            .query_map([], |row| row.get::<_, String>(0))?
            .map(|sql| db.prepare(&sql?))
            .collect::<rusqlite::Result<_>>()?;
        let (files, symbols) = (Table::Files.columns(), Table::Symbols.columns());
        Ok(Self {
            file: db.prepare(&upsert("files", "path", files))?,
            symbol: db.prepare(&upsert("symbols", "id", &format!("id, {symbols}")))?,
            symbols: db.prepare(
                "DELETE FROM symbols WHERE file_path = ? AND id NOT IN (SELECT value FROM json_each(?))",
            )?,
            clear,
        })
    }
}

fn upsert(table: &str, key: &str, columns: &str) -> String {
    let names: Vec<&str> = columns.split(',').map(str::trim_ascii).collect();
    let places = vec!["?"; names.len()].join(",");
    let others = names.iter().filter(|name| **name != key);
    let set: Vec<String> = others.map(|name| format!("{name} = excluded.{name}")).collect();
    format!(
        "INSERT INTO {table} ({columns}) VALUES ({places}) ON CONFLICT({key}) DO UPDATE SET {}",
        set.join(", ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rows::Cell;

    fn file_with_suites(path: &str, kind: &'static str) -> Rows {
        let mut rows = Rows::default();
        let path = rows.text(path);
        rows.table(Table::Files, [()], |row, ()| {
            row.add(&[&path, &"", &0_i64, &1_u32, &"ts", &0_i64, &0_i64, &false]);
        });
        rows.table(Table::TestSuites, 0..40_u32, |row, index| {
            let parent = index.checked_sub(1).map(|index| Cell::Id(Table::TestSuites, index));
            // The schema knows no other kind, and this one is not in the first statement.
            let kind = Cell::Fixed(if index == 39 { kind } else { "test" });
            row.add(&[&path, &"adds", &kind, &index, &index, &parent]);
            row.add(&[&false, &false, &false, &false, &"vitest"]);
        });
        rows
    }

    #[test]
    fn a_file_with_a_row_that_is_refused_leaves_the_next_ones_right() {
        let db = Connection::open_in_memory().unwrap();
        crate::create_tables(&db).unwrap();
        let mut store = FileStore::new(&db).unwrap();

        store.add(&file_with_suites("a.test.ts", "nonsense")).unwrap_err();
        store.add(&file_with_suites("b.test.ts", "test")).unwrap();

        let wrong: i64 = db
            .query_row(
                "SELECT count(*) FROM test_suites AS suite
                 LEFT JOIN test_suites AS parent ON parent.id = suite.parent_suite_id
                 WHERE suite.line_start > 0 AND parent.file_path IS NOT suite.file_path",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(wrong, 0);
    }

    #[test]
    fn links_inside_of_a_file_count_from_its_first_row() {
        let db = Connection::open_in_memory().unwrap();
        crate::create_tables(&db).unwrap();
        let mut store = FileStore::new(&db).unwrap();

        for path in ["a.test.ts", "b.test.ts"] {
            let mut rows = Rows::default();
            let path = rows.text(path);
            rows.table(Table::Files, [()], |row, ()| {
                row.add(&[&path, &"", &0_i64, &1_u32, &"ts", &0_i64, &0_i64, &false]);
            });
            // More than fit into one statement.
            rows.table(Table::TestSuites, 0..40_u32, |row, index| {
                let parent = index.checked_sub(1).map(|index| Cell::Id(Table::TestSuites, index));
                let kind = Cell::Fixed("test");
                row.add(&[&path, &"adds", &kind, &index, &index, &parent]);
                row.add(&[&false, &false, &false, &false, &"vitest"]);
            });
            store.add(&rows).unwrap();
        }

        let count = |filter: &str| -> i64 {
            let sql = format!("SELECT count(*) FROM test_suites WHERE {filter}");
            db.query_row(&sql, [], |row| row.get(0)).unwrap()
        };
        assert_eq!(count("parent_suite_id = id - 1 AND line_start > 0"), 78);
        assert_eq!(count("parent_suite_id IS NULL AND line_start = 0"), 2);
        assert_eq!(count("file_path = 'b.test.ts' AND id > 40"), 40);
    }

    /// A number says nothing about a file that is gone, even if another one gets
    /// it. A file that stays keeps its number.
    #[test]
    fn the_calls_of_a_deleted_file_never_go_to_another_one() {
        let db = Connection::open_in_memory().unwrap();
        crate::create_tables(&db).unwrap();
        db.execute_batch("PRAGMA foreign_keys = ON").unwrap();
        let mut store = FileStore::new(&db).unwrap();
        let file = |path: &str, callee: &str| {
            let mut rows = Rows::default();
            let path = rows.text(path);
            rows.table(Table::Files, [()], |row, ()| {
                row.add(&[&path, &"", &0_i64, &1_u32, &"ts", &0_i64, &0_i64, &false]);
            });
            rows.table(Table::Calls, [()], |row, ()| {
                row.add(&[&path, &"caller", &"caller", &callee, &1_u32, &0_u32, &1_u32]);
                row.add(&[&0_u32, &false, &false, &false, &false, &"ast"]);
                row.add(&[&Cell::Null, &false, &Cell::Null, &Cell::Null, &Cell::Null]);
            });
            rows
        };
        let calls = || -> String {
            let sql = "SELECT group_concat(file_path || ' ' || callee_name, ', ' ORDER BY id)
                       FROM calls";
            db.query_row(sql, [], |row| row.get(0)).unwrap()
        };
        let numbers = || -> String {
            let sql = "SELECT group_concat(id || path, ' ' ORDER BY id) FROM file_numbers";
            db.query_row(sql, [], |row| row.get(0)).unwrap()
        };

        store.add(&file("a.ts", "a")).unwrap();
        store.add(&file("b.ts", "b")).unwrap();
        db.execute("DELETE FROM files WHERE path = 'b.ts'", []).unwrap();
        assert_eq!(calls(), "a.ts a");
        store.add(&file("c.ts", "c")).unwrap();
        store.add(&file("b.ts", "new")).unwrap();
        store.replace("a.ts", &file("a.ts", "other"), &[]).unwrap();

        assert_eq!(calls(), "c.ts c, b.ts new, a.ts other");
        assert_eq!(numbers(), "1a.ts 2c.ts 3b.ts");
        let of_nobody = "SELECT count(*) FROM main.calls
                         WHERE file NOT IN (SELECT id FROM file_numbers)";
        assert_eq!(db.query_row(of_nobody, [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    }

    #[test]
    fn a_replaced_file_keeps_the_symbols_that_others_know() {
        let db = Connection::open_in_memory().unwrap();
        crate::create_tables(&db).unwrap();
        db.execute_batch("PRAGMA foreign_keys = ON").unwrap();
        let mut store = FileStore::new(&db).unwrap();
        let file = |names: &[&str]| {
            let mut rows = Rows::default();
            let path = rows.text("a.ts");
            rows.table(Table::Files, [()], |row, ()| {
                row.add(&[&path, &"", &0_i64, &1_u32, &"ts", &0_i64, &0_i64, &false]);
            });
            rows.table(Table::Symbols, names, |row, name| {
                row.add(&[&path, name, &"function", &1_u32, &1_u32, &"", &true, &false]);
                row.add(&[&Cell::Null; 7].map(|null| null as &dyn crate::rows::Value));
                row.add(&[&1_u32, &0_u32, &0_u32, &0_u32]);
                row.add(&[&Cell::Null; 4].map(|null| null as &dyn crate::rows::Value));
                row.add(&[&false, &false]);
                row.add(&[&Cell::Null; 4].map(|null| null as &dyn crate::rows::Value));
            });
            rows
        };
        let symbols = || -> String {
            let sql = "SELECT group_concat(id || name, ' ' ORDER BY id) FROM symbols";
            db.query_row(sql, [], |row| row.get(0)).unwrap()
        };

        store.add(&file(&["a", "b", "c"])).unwrap();
        store.replace("a.ts", &file(&["new", "c", "a"]), &[None, Some(3), Some(1)]).unwrap();
        assert_eq!(symbols(), "1a 3c 4new");
        store.replace("a.ts", &file(&["other"]), &[None]).unwrap();
        assert_eq!(symbols(), "5other");
    }
}
