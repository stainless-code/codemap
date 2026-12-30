use rusqlite::Connection;

use crate::insert::Insert;
use crate::rows::{Rows, Table};

/// Writes what single files hold. Create one for all files: it keeps the
/// prepared statements.
pub struct FileStore<'db> {
    /// By number of the table, as the two below.
    inserts: Vec<Insert<'db>>,
    /// The id of the first row of the current file.
    first_ids: Vec<i64>,
}

impl<'db> FileStore<'db> {
    pub fn new(db: &'db Connection) -> rusqlite::Result<Self> {
        let inserts = Table::ALL
            .iter()
            .map(|table| Insert::new(db, table.name(), table.columns()))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self { first_ids: vec![0; inserts.len()], inserts })
    }

    pub fn add(&mut self, rows: &Rows) -> rusqlite::Result<()> {
        let mut start = 0;
        for &(table, end) in &rows.tables {
            let insert = &mut self.inserts[table as usize];
            self.first_ids[table as usize] = insert.next_id();
            insert.cells(&rows.cells[start..end], &rows.texts, &self.first_ids)?;
            start = end;
        }
        Ok(())
    }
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
}
