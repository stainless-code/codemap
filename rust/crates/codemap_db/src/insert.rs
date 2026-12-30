use rusqlite::{Connection, OptionalExtension, Statement, ToSql};

/// So many rows go into one statement, as long as there are enough.
const MANY: usize = 32;

/// Adds rows to one table, in the order in which they are given.
pub struct Insert<'db> {
    db: &'db Connection,
    one: Statement<'db>,
    many: Statement<'db>,
    last_id: i64,
}

impl<'db> Insert<'db> {
    /// `columns` as in SQL, with commas between them.
    pub fn new(db: &'db Connection, table: &str, columns: &str) -> rusqlite::Result<Self> {
        let head = format!("INSERT INTO \"{table}\" ({columns}) VALUES ");
        let row = format!("({})", vec!["?"; columns.split(',').count()].join(","));
        let last_id = db
            .query_row("SELECT seq FROM sqlite_sequence WHERE name = ?", [table], |row| row.get(0))
            .optional()?
            .unwrap_or(0);
        Ok(Self {
            db,
            one: db.prepare(&format!("{head}{row}"))?,
            many: db.prepare(&format!("{head}{}", vec![row; MANY].join(",")))?,
            last_id,
        })
    }

    /// The id that the next row gets, in a table that counts them.
    pub fn next_id(&self) -> i64 {
        self.last_id + 1
    }

    pub fn row(
        &mut self,
        bind: impl FnOnce(&mut Values) -> rusqlite::Result<()>,
    ) -> rusqlite::Result<()> {
        bind(&mut Values { statement: &mut self.one, bound: 0 })?;
        self.one.raw_execute()?;
        self.last_id = self.db.last_insert_rowid();
        Ok(())
    }

    /// `bind` adds the values of one row, in the order of the columns.
    pub fn rows<T>(
        &mut self,
        rows: &[T],
        bind: impl Fn(&mut Values, &T) -> rusqlite::Result<()>,
    ) -> rusqlite::Result<()> {
        let (many, rest) = rows.as_chunks::<MANY>();
        for rows in many {
            let mut values = Values { statement: &mut self.many, bound: 0 };
            for row in rows {
                bind(&mut values, row)?;
            }
            self.many.raw_execute()?;
        }
        for row in rest {
            bind(&mut Values { statement: &mut self.one, bound: 0 }, row)?;
            self.one.raw_execute()?;
        }
        if !rows.is_empty() {
            self.last_id = self.db.last_insert_rowid();
        }
        Ok(())
    }
}

/// The values of a statement, bound one after the other.
pub struct Values<'a, 'db> {
    statement: &'a mut Statement<'db>,
    bound: usize,
}

impl Values<'_, '_> {
    pub fn add(&mut self, values: &[&dyn ToSql]) -> rusqlite::Result<()> {
        for value in values {
            self.bound += 1;
            self.statement.raw_bind_parameter(self.bound, value)?;
        }
        Ok(())
    }
}
