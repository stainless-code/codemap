use std::cell::RefCell;
use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::Loaded;
use crate::sql::{Chosen, Columns};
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
    origins: RefCell<FxHashMap<(Place, Modules), Option<Place>>>,
    loaded: Rc<Loaded>,
}

const EXPORTS: &str = "
    SELECT file_path, name, is_re_export = 1 AND re_export_source <> '',
           re_export_resolved_path, re_export_imported_name
    FROM exports";

impl Exports {
    pub(super) fn new(loaded: &Rc<Loaded>) -> Self {
        Self {
            local: FxHashMap::default(),
            named: FxHashMap::default(),
            stars: FxHashMap::default(),
            origins: RefCell::default(),
            loaded: Rc::clone(loaded),
        }
    }

    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        let is_chosen = files.condition("file_path");
        let mut statement =
            db.prepare_cached(&format!("{EXPORTS} WHERE {is_chosen} ORDER BY id"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let name = row.name(1, texts)?;
            let target = row.optional_file(3, texts)?;
            let imported = row.optional_text(4)?.map(|text| texts.name(text));
            if row.get::<_, Option<bool>>(2)? != Some(true) {
                self.local.insert((file, name), imported.unwrap_or(name));
            } else if name == Name::STAR {
                let targets = self.stars.entry(file).or_default();
                if let Some(target) = target
                    && !targets.contains(&target)
                {
                    targets.push(target);
                }
            } else {
                let is_module = imported.is_none();
                let name_there = imported.unwrap_or(name);
                self.named
                    .insert((file, name), ReExport { file: target, name: name_there, is_module });
            }
        }
        Ok(())
    }

    /// The name of the declaration that the file itself publishes as `name`.
    pub(crate) fn local(&self, file: File, name: Name) -> Option<Name> {
        self.loaded.look(file);
        self.local.get(&(file, name)).copied()
    }

    pub(crate) fn re_export(&self, file: File, name: Name) -> Option<ReExport> {
        self.loaded.look(file);
        self.named.get(&(file, name)).copied()
    }

    pub(crate) fn has_stars(&self, file: File) -> bool {
        self.loaded.look(file);
        self.stars.contains_key(&file)
    }

    /// Follows re-exports to the file that declares the name. Nothing if they
    /// lead to two declarations, out of the project, or too far.
    pub(crate) fn origin(&self, file: File, name: Name, modules: Modules) -> Option<Place> {
        let key = ((file, name), modules);
        if let Some(&known) = self.origins.borrow().get(&key) {
            return known;
        }
        let origin = self.follow((file, name), modules);
        if !self.loaded.is_missing_any() {
            self.origins.borrow_mut().insert(key, origin);
        }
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
