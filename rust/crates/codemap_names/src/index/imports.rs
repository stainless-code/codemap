use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::Loaded;
use super::symbols::Symbol;
use crate::sql::{Chosen, Columns};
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

impl RequiredModule {
    /// A formatter may put `require("…")` on the line below the name.
    pub(crate) fn is_held_by(self, variable: &Symbol) -> bool {
        (variable.line..=variable.line + 1).contains(&self.line)
    }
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
    required: FxHashMap<(File, Name), Vec<RequiredModule>>,
    /// The names of `import * as name` that aren't only types.
    namespaces: FxHashSet<(File, Name)>,
    /// Where a file loads a module with `require("…")` or `import("…")`.
    loaded_modules: FxHashMap<(File, Name), File>,
    loaded: Rc<Loaded>,
}

/// `import name = require("…")` and `const name = require("…")`.
#[derive(Clone, Copy)]
pub(crate) struct RequiredModule {
    pub(crate) line: u32,
    pub(crate) target: Option<File>,
}

const SPECIFIERS: &str = "
    SELECT s.file_path, s.local_name, s.source, s.imported_name, i.id IS NOT NULL,
           i.resolved_path, s.kind = 'namespace' AND s.is_type_only = 0
    FROM import_specifiers s LEFT JOIN imports i ON i.id = s.import_id";

const SOURCES: &str = "
    SELECT file_path, source, resolved_path FROM imports WHERE resolved_path IS NOT NULL";

const REQUIRED: &str = "
    SELECT i.file_path, substr(j.value, 6), i.line_number, i.resolved_path
    FROM imports i, json_each(i.specifiers) j
    WHERE i.kind = 'require' AND j.value LIKE '* as %'";

const LOADED_MODULES: &str = "
    SELECT file_path, source_text, resolved_path FROM dynamic_imports
    WHERE source_kind = 'literal' AND source_text IS NOT NULL AND resolved_path IS NOT NULL";

impl Imports {
    pub(super) fn new(loaded: &Rc<Loaded>) -> Self {
        Self {
            by_local_name: FxHashMap::default(),
            by_source: FxHashMap::default(),
            targets: FxHashSet::default(),
            required: FxHashMap::default(),
            namespaces: FxHashSet::default(),
            loaded_modules: FxHashMap::default(),
            loaded: Rc::clone(loaded),
        }
    }

    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        let is_chosen = files.condition("s.file_path");
        let sql = format!("{SPECIFIERS} WHERE {is_chosen} ORDER BY s.id");
        let mut statement = db.prepare_cached(&sql)?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let key = (row.file(0, texts)?, row.name(1, texts)?);
            let link = match (row.get(4)?, row.optional_file(5, texts)?) {
                (false, _) => Link::Unknown,
                (true, None) => Link::Nowhere,
                (true, Some(file)) => Link::To(file),
            };
            if row.get(6)? {
                self.namespaces.insert(key);
            }
            let source = row.name(2, texts)?;
            self.by_local_name.insert(key, Import { source, imported: row.name(3, texts)?, link });
        }

        let is_chosen = files.condition("file_path");
        let mut statement = db.prepare_cached(&format!("{SOURCES} AND {is_chosen} ORDER BY id"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let target = row.file(2, texts)?;
            self.by_source.insert((file, row.name(1, texts)?), target);
            self.targets.insert((file, target));
        }

        // In the order of the file, so that the last one of a source wins.
        let sql = format!("{LOADED_MODULES} AND {is_chosen} ORDER BY file_path, line_start, id");
        let mut statement = db.prepare_cached(&sql)?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let key = (row.file(0, texts)?, row.name(1, texts)?);
            self.loaded_modules.insert(key, row.file(2, texts)?);
        }

        let is_chosen = files.condition("i.file_path");
        let sql = format!("{REQUIRED} AND {is_chosen} ORDER BY i.id, j.key");
        let mut statement = db.prepare_cached(&sql)?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let key = (row.file(0, texts)?, row.name(1, texts)?);
            let module = RequiredModule { line: row.get(2)?, target: row.optional_file(3, texts)? };
            self.required.entry(key).or_default().push(module);
        }
        Ok(())
    }

    pub(crate) fn required(&self, file: File, name: Name) -> &[RequiredModule] {
        self.loaded.look(file);
        self.required.get(&(file, name)).map_or(&[], Vec::as_slice)
    }

    pub(crate) fn is_namespace(&self, file: File, name: Name) -> bool {
        self.loaded.look(file);
        self.namespaces.contains(&(file, name))
    }

    pub(crate) fn loaded_module(&self, file: File, source: Name) -> Option<File> {
        self.loaded.look(file);
        self.loaded_modules.get(&(file, source)).copied()
    }

    pub(crate) fn named(&self, file: File, name: Name) -> Option<Import> {
        self.loaded.look(file);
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
        self.loaded.look(file);
        self.by_source.get(&(file, source)).copied()
    }

    /// Whether any import of the file leads there.
    pub(crate) fn has_target(&self, file: File, target: File) -> bool {
        self.loaded.look(file);
        self.targets.contains(&(file, target))
    }
}
