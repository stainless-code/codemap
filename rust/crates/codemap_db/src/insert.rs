use rusqlite::types::Null;
use rusqlite::{Connection, OptionalExtension, Statement, ToSql};

use crate::rows::{Cell, Table};

/// So many rows go into one statement, as long as there are enough.
const MANY: usize = 32;

/// Adds rows to one table, in the order in which they are given.
pub struct Insert<'db> {
    db: &'db Connection,
    one: Statement<'db>,
    many: Statement<'db>,
    columns: usize,
    last_id: i64,
}

impl<'db> Insert<'db> {
    /// `columns` as in SQL, with commas between them.
    pub fn new(db: &'db Connection, table: &str, columns: &str) -> rusqlite::Result<Self> {
        let head = format!("INSERT INTO main.\"{table}\" ({columns}) VALUES ");
        let columns = columns.split(',').count();
        let row = format!("({})", vec!["?"; columns].join(","));
        let last_id = db
            .query_row("SELECT seq FROM sqlite_sequence WHERE name = ?", [table], |row| row.get(0))
            .optional()?
            .unwrap_or(0);
        Ok(Self {
            db,
            one: db.prepare(&format!("{head}{row}"))?,
            many: db.prepare(&format!("{head}{}", vec![row; MANY].join(",")))?,
            columns,
            last_id,
        })
    }

    /// The id that the next row gets, in a table that counts them.
    pub fn next_id(&self) -> i64 {
        self.last_id + 1
    }

    /// Somebody else has added so many rows, with the next ids.
    pub(crate) fn skip(&mut self, count: i64) {
        self.last_id += count;
    }

    /// Adds the rows whose values are `cells`, one row after the other.
    pub(crate) fn cells(&mut self, cells: &[Cell], texts: &str, ids: &Ids) -> rusqlite::Result<()> {
        let many = cells.chunks_exact(self.columns * MANY);
        let rest = many.remainder().chunks_exact(self.columns);
        for (is_many, cells) in
            many.map(|cells| (true, cells)).chain(rest.map(|cells| (false, cells)))
        {
            let statement = if is_many { &mut self.many } else { &mut self.one };
            for (place, cell) in (1..).zip(cells) {
                bind(statement, place, *cell, texts, ids)?;
            }
            statement.raw_execute()?;
            self.last_id = self.db.last_insert_rowid();
        }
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

/// The ids that the rows of the current file have.
#[derive(Default)]
pub(crate) struct Ids {
    /// The number of the file itself.
    pub(crate) file: i64,
    /// By number of the table: that of the first row. The others follow.
    pub(crate) first: Vec<i64>,
    /// Those of the symbols, if some of them have kept theirs.
    pub(crate) symbols: Vec<i64>,
}

impl Ids {
    fn of(&self, table: Table, index: u32) -> i64 {
        match self.symbols.get(index as usize) {
            Some(&id) if table == Table::Symbols => id,
            _ => self.first[table as usize] + i64::from(index),
        }
    }
}

pub(crate) fn bind(
    statement: &mut Statement,
    place: usize,
    cell: Cell,
    texts: &str,
    ids: &Ids,
) -> rusqlite::Result<()> {
    match cell {
        Cell::Null => statement.raw_bind_parameter(place, Null),
        Cell::Number(number) => statement.raw_bind_parameter(place, number),
        Cell::Fixed(text) => statement.raw_bind_parameter(place, text),
        Cell::Text(start, end) => {
            statement.raw_bind_parameter(place, &texts[start as usize..end as usize])
        }
        Cell::File => statement.raw_bind_parameter(place, ids.file),
        Cell::Id(table, index) => statement.raw_bind_parameter(place, ids.of(table, index)),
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
