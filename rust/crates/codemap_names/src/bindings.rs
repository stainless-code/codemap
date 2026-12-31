use rusqlite::{Connection, Row, Statement};

use crate::index::{Binding, Index, Site, Space};
use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

const REFERENCES: &str = r#"
    SELECT id, file_path, name, scope_local_id, kind, line_start, column_start,
           is_write, unindexed_scope_local_id, is_qualifier,
           resolved_symbol_id, resolution_kind, is_external
    FROM "references" LEFT JOIN bindings ON reference_id = id WHERE kind <> 'member'"#;

const INSERT: &str =
    "INSERT INTO bindings (reference_id, resolved_symbol_id, resolution_kind, is_external) VALUES ";

const ROW: &str = "(?,?,?,?)";

/// With one statement for each row, cal.com takes a third longer altogether.
const ROWS_AT_ONCE: usize = 32;

pub(crate) fn rebuild(db: &Connection, index: &Index, texts: &mut Texts) -> rusqlite::Result<()> {
    db.execute("DELETE FROM bindings", [])?;
    let mut insert = Insert::new(db)?;
    let mut references = db.prepare(&format!("{REFERENCES} ORDER BY id"))?;
    let mut rows = references.query([])?;
    // One file's references follow each other.
    let mut file = None;
    while let Some(row) = rows.next()? {
        let path = row.text(1)?;
        let file = match file {
            Some(known) if texts.path(known) == path => known,
            _ => *file.insert(texts.file(path)),
        };
        // The index holds all files. A name that isn't in it is one that nothing
        // declares or imports.
        let binding = match texts.known_name(row.text(2)?) {
            Some(name) => bind(row, file, name, index)?,
            None => Binding::Unresolved,
        };
        insert.add(row.get(0)?, binding)?;
    }
    insert.finish()
}

/// `file` and `name` are those of the reference.
fn bind<'a>(row: &Row, file: File, name: Name, index: &'a Index) -> rusqlite::Result<Binding<'a>> {
    if index.python.has(file) {
        return Ok(index.resolve_python(file, name, row.get(3)?));
    }
    let space = if row.text(4)? == "type" { Space::Type } else { Space::Value };
    let is_write: bool = row.get(7)?;
    let link = if space == Space::Type || is_write {
        None
    } else {
        index.links.at(file, row.get(5)?, row.get(6)?)
    };
    Ok(index.resolve(Site {
        link,
        hidden_from: row.get(8)?,
        is_qualifier: row.get(9)?,
        ..Site::new(file, name, Some(row.get(3)?), space)
    }))
}

/// Links the references in these files again, and writes only what differs.
pub(crate) fn update(
    db: &Connection,
    index: &mut Index,
    texts: &mut Texts,
    files: &[String],
) -> rusqlite::Result<()> {
    let mut references = db.prepare(&format!("{REFERENCES} AND file_path = ? ORDER BY id"))?;
    let mut write =
        db.prepare(&format!("{}{ROW}", INSERT.replace("INSERT", "INSERT OR REPLACE")))?;
    index.until_known(
        db,
        texts,
        files,
        |index, texts, file| {
            let mut changed = Vec::new();
            let mut rows = references.query([texts.path(file)])?;
            while let Some(row) = rows.next()? {
                let binding = bind(row, file, row.name(2, texts)?, index)?;
                let symbol = binding.symbol().map(|symbol| symbol.id);
                let is_same = row.optional_text(11)? == Some(binding.kind())
                    && row.get::<_, Option<i64>>(10)? == symbol
                    && row.get::<_, Option<bool>>(12)? == Some(binding.is_external());
                if !is_same {
                    changed.push((row.get(0)?, symbol, binding.kind(), binding.is_external()));
                }
            }
            Ok(changed)
        },
        |changed: Vec<(i64, Option<i64>, &str, bool)>| {
            changed.into_iter().try_for_each(|row| write.execute(row).map(drop))
        },
    )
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
    format!("{INSERT}{}", vec![ROW; rows].join(","))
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
