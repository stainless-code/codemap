//! What people and commands wrote into an index. No run can make it again.

use rusqlite::types::Value;
use rusqlite::{Connection, params_from_iter};

/// Whatever makes room for a new index keeps these tables.
pub(crate) const TABLES: [&str; 3] = ["query_baselines", "coverage", "recipe_recency"];

/// For an index that goes on somewhere else, as that of another project.
pub fn forget(db: &Connection) -> rusqlite::Result<()> {
    TABLES.iter().try_for_each(|table| db.execute_batch(&format!("DELETE FROM {table}")))
}

/// Copies it into another index, which has nothing saved yet. Gives the tables
/// whose rows don't fit there, or can't be read.
pub fn take_over(old: &Connection, new: &mut Connection) -> Vec<&'static str> {
    let mut lost = Vec::new();
    for table in TABLES {
        let is_there = old.table_exists(None, table);
        // If nobody can tell whether it is there, its rows can't be read either.
        if is_there != Ok(false) && take_over_table(table, old, new).is_err() {
            lost.push(table);
        }
    }
    lost
}

/// All rows, or none if one of them doesn't fit.
fn take_over_table(table: &str, old: &Connection, new: &mut Connection) -> rusqlite::Result<()> {
    let columns = |db: &Connection| -> rusqlite::Result<Vec<String>> {
        db.prepare("SELECT name FROM pragma_table_info(?)")?
            .query_map([table], |row| row.get(0))?
            .collect()
    };
    let known = columns(new)?;
    let columns: Vec<String> =
        columns(old)?.into_iter().filter(|column| known.contains(column)).collect();
    let names = columns.join(", ");
    let places = vec!["?"; columns.len()].join(", ");

    let transaction = new.transaction()?;
    {
        let mut insert =
            transaction.prepare(&format!("INSERT INTO {table} ({names}) VALUES ({places})"))?;
        let mut read = old.prepare(&format!("SELECT {names} FROM {table}"))?;
        let mut rows = read.query([])?;
        while let Some(row) = rows.next()? {
            let values: Vec<Value> =
                (0..columns.len()).map(|at| row.get(at)).collect::<Result<_, _>>()?;
            insert.execute(params_from_iter(values))?;
        }
    }
    transaction.commit()
}
