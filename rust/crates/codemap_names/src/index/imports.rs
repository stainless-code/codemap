use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

#[derive(Clone, Copy)]
pub(crate) struct Import {
    pub(crate) source: Name,
    pub(crate) imported: Name,
    link: Link,
}

#[derive(Clone, Copy)]
enum Link {
    To(File),
    Nowhere,
    /// The row doesn't say which import statement it belongs to.
    Unknown,
}

impl Import {
    /// The target of its own statement, without a second guess.
    pub(crate) fn linked_target(self) -> Option<File> {
        match self.link {
            Link::To(target) => Some(target),
            Link::Nowhere | Link::Unknown => None,
        }
    }
}

pub(crate) struct Imports {
    /// By the name that the file uses. The last one wins.
    by_local_name: FxHashMap<(File, Name), Import>,
    by_source: FxHashMap<(File, Name), File>,
    targets: FxHashSet<(File, File)>,
}

const SPECIFIERS: &str = "
    SELECT s.file_path, s.local_name, s.source, s.imported_name, i.id IS NOT NULL, i.resolved_path
    FROM import_specifiers s LEFT JOIN imports i ON i.id = s.import_id ORDER BY s.id";

const SOURCES: &str = "
    SELECT file_path, source, resolved_path FROM imports
    WHERE resolved_path IS NOT NULL ORDER BY id";

impl Imports {
    pub(super) fn load(db: &Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        let mut by_local_name = FxHashMap::default();
        let mut statement = db.prepare(SPECIFIERS)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let key = (row.file(0, texts)?, row.name(1, texts)?);
            let link = match (row.get(4)?, row.optional_file(5, texts)?) {
                (false, _) => Link::Unknown,
                (true, None) => Link::Nowhere,
                (true, Some(file)) => Link::To(file),
            };
            let source = row.name(2, texts)?;
            by_local_name.insert(key, Import { source, imported: row.name(3, texts)?, link });
        }

        let mut by_source = FxHashMap::default();
        let mut targets = FxHashSet::default();
        let mut statement = db.prepare(SOURCES)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let target = row.file(2, texts)?;
            by_source.insert((file, row.name(1, texts)?), target);
            targets.insert((file, target));
        }
        Ok(Self { by_local_name, by_source, targets })
    }

    pub(crate) fn named(&self, file: File, name: Name) -> Option<Import> {
        self.by_local_name.get(&(file, name)).copied()
    }

    pub(crate) fn target_of(&self, file: File, import: Import) -> Option<File> {
        match import.link {
            Link::To(target) => Some(target),
            Link::Nowhere => None,
            Link::Unknown => self.target_of_source(file, import.source),
        }
    }

    /// Where the file's last import from this source leads.
    pub(crate) fn target_of_source(&self, file: File, source: Name) -> Option<File> {
        self.by_source.get(&(file, source)).copied()
    }

    /// Whether any import of the file leads there.
    pub(crate) fn has_target(&self, file: File, target: File) -> bool {
        self.targets.contains(&(file, target))
    }
}
