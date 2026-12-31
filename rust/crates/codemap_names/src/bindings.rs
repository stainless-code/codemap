use std::rc::Rc;

use rusqlite::{Connection, Row, Statement};

use crate::calls::method_as_value;
use crate::index::{Binding, Index, Site, Space};
use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

const REFERENCES: &str = r#"
    SELECT id, file_path, name, scope_local_id, kind, line_start, column_start,
           is_write, unindexed_scope_local_id, is_qualifier,
           resolved_symbol_id, resolution_kind, is_external, receiver_type
    FROM "references" LEFT JOIN bindings ON reference_id = id 
    WHERE (kind <> 'member' OR receiver_type IS NOT NULL)"#;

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
    let mut before = Before::default();
    while let Some(row) = rows.next()? {
        let path = row.text(1)?;
        let file = match file {
            Some(known) if texts.path(known) == path => known,
            _ => *file.insert(texts.file(path)),
        };
        // The index holds all files. A name that isn't in it is one that nothing
        // declares or imports.
        let binding = match texts.known_name(row.text(2)?) {
            Some(name) => {
                let mut reference = Reference::read(row, file, name)?;
                reference.written = before.written_with(&reference, index, texts);
                reference.bind(index, texts)
            }
            None if row.text(4)? == "member" => None,
            None => Some(Binding::Unresolved),
        };
        if let Some(binding) = binding {
            insert.add(row.get(0)?, binding)?;
        }
    }
    insert.finish()
}

/// A name in a file, as its row says it.
struct Reference {
    id: i64,
    site: Site,
    /// `store.New` in Go, for the `New` in it.
    written: Option<Name>,
    /// What stands before the dot of a member in Go, as `calls` has it.
    receiver: Option<Rc<str>>,
    /// The line and the column where a link can stand: neither a type nor a name
    /// that is written to is one.
    link_at: Option<(u32, u32)>,
}

impl Reference {
    fn read(row: &Row, file: File, name: Name) -> rusqlite::Result<Self> {
        let space = if row.text(4)? == "type" { Space::Type } else { Space::Value };
        let is_write: bool = row.get(7)?;
        let may_be_link = space == Space::Value && !is_write;
        Ok(Self {
            id: row.get(0)?,
            written: None,
            receiver: row.optional_text(13)?.map(Into::into),
            site: Site {
                hidden_from: row.get(8)?,
                is_qualifier: row.get(9)?,
                ..Site::new(file, name, Some(row.get(3)?), space)
            },
            link_at: if may_be_link { Some((row.get(5)?, row.get(6)?)) } else { None },
        })
    }

    /// Nothing for a member that isn't a method, or that nobody can follow.
    fn bind<'a>(&self, index: &'a Index, texts: &mut Texts) -> Option<Binding<'a>> {
        let Site { file, name, scope, .. } = self.site;
        if let Some(receiver) = &self.receiver {
            let (declared, id) = method_as_value(index, texts, file, receiver, name)?;
            let symbols = index.symbols.named(declared, name).iter();
            let method = symbols.into_iter().find(|symbol| symbol.id == id)?;
            return Some(if declared == file {
                Binding::SameFile(method)
            } else {
                Binding::Imported(Some(method))
            });
        }
        if index.python.has(file) {
            return Some(index.resolve_python(file, name, scope.unwrap_or_default()));
        }
        if index.go.has(file) {
            return Some(index.resolve_go(file, name, self.written));
        }
        let link = self.link_at.and_then(|(line, column)| index.links.at(file, line, column));
        Some(index.resolve(Site { link, ..self.site }))
    }
}

/// The package that stood before a name of Go. The parser writes the two behind each
/// other.
#[derive(Default)]
struct Before(Option<(File, Name)>);

impl Before {
    fn written_with(
        &mut self,
        reference: &Reference,
        index: &Index,
        texts: &Texts,
    ) -> Option<Name> {
        let Site { file, name, is_qualifier, .. } = reference.site;
        if !index.go.has(file) {
            return None;
        }
        let package = self.0.take().filter(|(other, _)| *other == file);
        self.0 = is_qualifier.then_some((file, name));
        let package = texts.name_text(package?.1);
        // An unknown one is no name of the own package.
        let written = texts.known_name(&format!("{package}.{}", texts.name_text(name)));
        written.or(Some(Name::DEFAULT))
    }
}

/// What the index says about a reference so far.
struct Stored<K> {
    symbol: Option<i64>,
    kind: Option<K>,
    is_external: Option<bool>,
}

impl<K: AsRef<str>> Stored<K> {
    fn is(&self, binding: Option<Binding>) -> bool {
        let Some(binding) = binding else { return self.kind.is_none() };
        self.kind.as_ref().map(AsRef::as_ref) == Some(binding.kind())
            && self.symbol == binding.symbol().map(|symbol| symbol.id)
            && self.is_external == Some(binding.is_external())
    }
}

/// Links the references in these files again, and writes only what differs.
///
/// A name can lead into a file that isn't loaded yet. Then only this reference
/// is asked again, not all of its file: nearly every file has such a name, and
/// has thousands of others.
pub(crate) fn update(
    db: &Connection,
    index: &mut Index,
    texts: &mut Texts,
    files: &[String],
) -> rusqlite::Result<()> {
    let mut references = db.prepare(&format!("{REFERENCES} AND file_path = ? ORDER BY id"))?;
    let mut write =
        db.prepare(&format!("{}{ROW}", INSERT.replace("INSERT", "INSERT OR REPLACE")))?;
    let mut delete = db.prepare("DELETE FROM bindings WHERE reference_id = ?")?;
    let mut write = |id: i64, binding: Option<Binding>| {
        let Some(binding) = binding else { return delete.execute([id]).map(drop) };
        let symbol = binding.symbol().map(|symbol| symbol.id);
        write.execute((id, symbol, binding.kind(), binding.is_external())).map(drop)
    };
    let mut missing = files.iter().map(|path| texts.file(path)).collect();
    index.add(db, texts, &missing)?;
    missing.clear();
    let mut open = Vec::new();
    for path in files {
        let file = texts.file(path);
        let mut before = Before::default();
        let mut rows = references.query([path])?;
        while let Some(row) = rows.next()? {
            let mut reference = Reference::read(row, file, row.name(2, texts)?)?;
            reference.written = before.written_with(&reference, index, texts);
            let stored = Stored {
                symbol: row.get(10)?,
                kind: row.optional_text(11)?,
                is_external: row.get(12)?,
            };
            let binding = reference.bind(index, texts);
            let missed = index.missing();
            if !missed.is_empty() {
                missing.extend(missed);
                let Stored { symbol, kind, is_external } = stored;
                let kind = kind.map(str::to_owned);
                open.push((reference, Stored { symbol, kind, is_external }));
            } else if !stored.is(binding) {
                write(reference.id, binding)?;
            }
        }
    }
    while !open.is_empty() {
        index.add(db, texts, &std::mem::take(&mut missing))?;
        let mut unanswered = Vec::new();
        for (reference, stored) in open {
            let binding = reference.bind(index, texts);
            let missed = index.missing();
            if !missed.is_empty() {
                missing.extend(missed);
                unanswered.push((reference, stored));
            } else if !stored.is(binding) {
                write(reference.id, binding)?;
            }
        }
        open = unanswered;
    }
    Ok(())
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
