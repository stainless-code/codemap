use rusqlite::{Connection, Statement};

use crate::index::{Binding, Index, Site, Space};
use crate::sql::Columns;
use crate::texts::Texts;

const REFERENCES: &str = r#"
    SELECT id, file_path, name, scope_local_id, kind, line_start, column_start,
           is_write, unindexed_scope_local_id, is_qualifier
    FROM "references" WHERE kind <> 'member' ORDER BY id"#;

const INSERT: &str =
    "INSERT INTO bindings (reference_id, resolved_symbol_id, resolution_kind, is_external) VALUES ";

/// With one statement for each row, cal.com takes a third longer altogether.
const ROWS_AT_ONCE: usize = 32;

pub(crate) fn rebuild(db: &Connection, index: &Index, texts: &mut Texts) -> rusqlite::Result<()> {
    db.execute("DELETE FROM bindings", [])?;
    let mut insert = Insert::new(db)?;
    let mut references = db.prepare(REFERENCES)?;
    let mut rows = references.query([])?;
    // One file's references follow each other.
    let mut file = None;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let path = row.text(1)?;
        if file.is_none_or(|known| texts.path(known) != path) {
            file = Some(texts.file(path));
        }
        // An unknown name is one that nothing declares or imports.
        let binding = match (file, texts.known_name(row.text(2)?)) {
            (Some(file), Some(name)) => {
                let space = if row.text(4)? == "type" { Space::Type } else { Space::Value };
                let is_write: bool = row.get(7)?;
                let link = if space == Space::Type || is_write {
                    None
                } else {
                    index.links.at(file, row.get(5)?, row.get(6)?)
                };
                index.resolve(Site {
                    link,
                    hidden_from: row.get(8)?,
                    is_qualifier: row.get(9)?,
                    ..Site::new(file, name, Some(row.get(3)?), space)
                })
            }
            _ => Binding::Unresolved,
        };
        insert.add(id, binding)?;
    }
    insert.finish()
}

struct Insert<'a> {
    db: &'a Connection,
    many: Statement<'a>,
    waiting: Vec<(i64, Binding<'a>)>,
}

impl<'a> Insert<'a> {
    fn new(db: &'a Connection) -> rusqlite::Result<Self> {
        let many = db.prepare(&insert_of(ROWS_AT_ONCE))?;
        Ok(Self { db, many, waiting: Vec::with_capacity(ROWS_AT_ONCE) })
    }

    fn add(&mut self, reference: i64, binding: Binding<'a>) -> rusqlite::Result<()> {
        self.waiting.push((reference, binding));
        if self.waiting.len() == ROWS_AT_ONCE {
            run(&mut self.many, &self.waiting)?;
            self.waiting.clear();
        }
        Ok(())
    }

    fn finish(self) -> rusqlite::Result<()> {
        if self.waiting.is_empty() {
            return Ok(());
        }
        run(&mut self.db.prepare(&insert_of(self.waiting.len()))?, &self.waiting)
    }
}

fn insert_of(rows: usize) -> String {
    format!("{INSERT}{}", vec!["(?,?,?,?)"; rows].join(","))
}

fn run(insert: &mut Statement, rows: &[(i64, Binding)]) -> rusqlite::Result<()> {
    for (first, &(reference, binding)) in (1..).step_by(4).zip(rows) {
        insert.raw_bind_parameter(first, reference)?;
        insert.raw_bind_parameter(first + 1, binding.symbol().map(|symbol| symbol.id))?;
        insert.raw_bind_parameter(first + 2, binding.kind())?;
        insert.raw_bind_parameter(first + 3, binding.is_external())?;
    }
    insert.raw_execute()?;
    Ok(())
}
