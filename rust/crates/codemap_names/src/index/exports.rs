use std::cell::RefCell;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

const MAX_DEPTH: u32 = 10;

/// What a file publishes under a name.
type Place = (File, Name);

#[derive(Clone, Copy)]
pub(crate) struct ReExport {
    pub(crate) file: Option<File>,
    pub(crate) name: Name,
    /// `export * as name from "…"`
    pub(crate) is_module: bool,
}

/// How to read `export * as name`.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Modules {
    /// It ends at the module itself, written as `*`.
    Known,
    /// It asks the module for an export with that name.
    AsNames,
}

pub(crate) struct Exports {
    local: FxHashMap<Place, Name>,
    named: FxHashMap<Place, ReExport>,
    /// The targets of `export *`, each once, also when none could be resolved.
    stars: FxHashMap<File, Vec<File>>,
    /// Where `export { name }` and `export default name` name their symbol.
    sites: FxHashSet<(File, u32, u32)>,
    origins: RefCell<FxHashMap<(Place, Modules), Option<Place>>>,
}

const EXPORTS: &str = "
    SELECT file_path, name, is_re_export = 1 AND re_export_source <> '',
           re_export_resolved_path, re_export_imported_name,
           CASE is_re_export WHEN 0 THEN local_line END, local_column
    FROM exports ORDER BY id";

impl Exports {
    pub(super) fn load(db: &Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        let mut local = FxHashMap::default();
        let mut named = FxHashMap::default();
        let mut stars: FxHashMap<File, Vec<File>> = FxHashMap::default();
        let mut sites = FxHashSet::default();
        let mut statement = db.prepare(EXPORTS)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let name = row.name(1, texts)?;
            let target = row.optional_file(3, texts)?;
            let imported = row.optional_text(4)?.map(|text| texts.name(text));
            if let (Some(line), Some(column)) = (row.get(5)?, row.get(6)?) {
                sites.insert((file, line, column));
            }
            if row.get::<_, Option<bool>>(2)? != Some(true) {
                local.insert((file, name), imported.unwrap_or(name));
            } else if name == Name::STAR {
                let targets = stars.entry(file).or_default();
                if let Some(target) = target
                    && !targets.contains(&target)
                {
                    targets.push(target);
                }
            } else {
                let is_module = imported.is_none();
                let name_there = imported.unwrap_or(name);
                named.insert((file, name), ReExport { file: target, name: name_there, is_module });
            }
        }
        Ok(Self { local, named, stars, sites, origins: RefCell::default() })
    }

    /// The name of the declaration that the file itself publishes as `name`.
    pub(crate) fn local(&self, file: File, name: Name) -> Option<Name> {
        self.local.get(&(file, name)).copied()
    }

    pub(crate) fn re_export(&self, file: File, name: Name) -> Option<ReExport> {
        self.named.get(&(file, name)).copied()
    }

    pub(crate) fn has_stars(&self, file: File) -> bool {
        self.stars.contains_key(&file)
    }

    pub(crate) fn is_site(&self, file: File, line: u32, column: u32) -> bool {
        self.sites.contains(&(file, line, column))
    }

    /// Follows re-exports to the file that declares the name. Nothing if they
    /// lead to two declarations, out of the project, or too far.
    pub(crate) fn origin(&self, file: File, name: Name, modules: Modules) -> Option<Place> {
        let key = ((file, name), modules);
        if let Some(&known) = self.origins.borrow().get(&key) {
            return known;
        }
        let origin = self.follow((file, name), modules);
        self.origins.borrow_mut().insert(key, origin);
        origin
    }

    fn follow(&self, start: Place, modules: Modules) -> Option<Place> {
        let mut queue = vec![(start, 0)];
        let mut visited = FxHashSet::default();
        let mut origin = None;
        let mut next = 0;
        while let Some(&(place, depth)) = queue.get(next) {
            next += 1;
            if !visited.insert(place) {
                continue;
            }
            let (file, name) = place;
            let re_export = self.re_export(file, name);
            let reached = self.local(file, name).map(|declared| (file, declared)).or_else(|| {
                let module = re_export.filter(|to| to.is_module && modules == Modules::Known)?;
                Some((module.file?, Name::STAR))
            });
            if let Some(reached) = reached {
                if origin.is_some_and(|other| other != reached) {
                    return None;
                }
                origin = Some(reached);
                continue;
            }
            if let Some(to) = re_export {
                let target = to.file.filter(|_| depth < MAX_DEPTH)?;
                queue.push(((target, to.name), depth + 1));
            } else if name != Name::DEFAULT
                && let Some(targets) = self.stars.get(&file)
                && !targets.is_empty()
            {
                if depth == MAX_DEPTH {
                    return None;
                }
                queue.extend(targets.iter().map(|&target| ((target, name), depth + 1)));
            }
        }
        origin
    }
}
