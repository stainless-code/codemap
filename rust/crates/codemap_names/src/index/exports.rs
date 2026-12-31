use std::cell::RefCell;
use std::collections::hash_map::Entry;
use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::Loaded;
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

const MAX_DEPTH: u32 = 10;

/// Up to here, it is as fast to look at all targets.
const FEW: usize = 32;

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
    star_links: FxHashSet<(File, File)>,
    /// What stands in the namespace behind `export = name`, as in
    /// `declare namespace name { export type { Docs } }`.
    in_namespace: FxHashSet<Place>,
    /// The files that publish a name themselves.
    publishers: FxHashMap<Name, Vec<File>>,
    /// The `helper.d.ts` beside a `helper.js`.
    declared_in: FxHashMap<File, File>,
    /// Of files with many `export *`, the targets that have one, too.
    deeper: RefCell<FxHashMap<File, Rc<[File]>>>,
    origins: RefCell<FxHashMap<(Place, Modules), Option<Place>>>,
    loaded: Rc<Loaded>,
}

const EXPORTS: &str = "
    SELECT file_path, name, is_re_export = 1 AND re_export_source <> '',
           re_export_resolved_path, re_export_imported_name, kind
    FROM exports";

const IN_NAMESPACE: &str = r#"
    SELECT r.file_path, r.name
    FROM symbols n
    JOIN scopes s ON s.file_path = n.file_path AND s.parent_local_id = 0
      AND s.kind = 'namespace' AND s.owner_symbol_name = n.name AND s.line_start = n.line_start
    JOIN "references" r ON r.file_path = s.file_path AND r.scope_local_id = s.local_id
      AND r.kind = 'value'
    WHERE n.kind = 'namespace' AND n.is_default_export = 1 AND n.scope_local_id = 0"#;

const DECLARATIONS: &str = "SELECT path FROM files WHERE path GLOB '*.d.*ts'";

/// The kind of what a module in Python has, but doesn't offer.
const INTERNAL: &str = "internal";

/// The files whose types a `.d.ts` has, or a `.pyi`.
pub(crate) fn scripts_beside(path: &str) -> Vec<String> {
    let scripts: [(&str, &[&str]); 4] = [
        (".d.ts", &[".js", ".jsx"]),
        (".d.mts", &[".mjs"]),
        (".d.cts", &[".cjs"]),
        (".pyi", &[".py"]),
    ];
    let beside = scripts.iter().find_map(|(end, scripts)| Some((path.strip_suffix(end)?, scripts)));
    beside.map_or_else(Vec::new, |(stem, scripts)| {
        scripts.iter().map(|script| format!("{stem}{script}")).collect()
    })
}

impl Exports {
    pub(super) fn new(
        db: &Connection,
        texts: &mut Texts,
        loaded: &Rc<Loaded>,
    ) -> rusqlite::Result<Self> {
        let mut declared_in = FxHashMap::default();
        let mut statement = db.prepare_cached(DECLARATIONS)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let path = row.text(0)?;
            for script in scripts_beside(path) {
                declared_in.insert(texts.file(&script), texts.file(path));
            }
        }
        Ok(Self {
            local: FxHashMap::default(),
            named: FxHashMap::default(),
            stars: FxHashMap::default(),
            star_links: FxHashSet::default(),
            in_namespace: FxHashSet::default(),
            publishers: FxHashMap::default(),
            declared_in,
            deeper: RefCell::default(),
            origins: RefCell::default(),
            loaded: Rc::clone(loaded),
        })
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
            let is_re_export = row.get::<_, Option<bool>>(2)? == Some(true);
            if is_re_export && name == Name::STAR {
                let targets = self.stars.entry(file).or_default();
                targets.extend(target.filter(|&target| self.star_links.insert((file, target))));
                continue;
            }
            self.publishers.entry(name).or_default().push(file);
            if is_re_export {
                let is_module = imported.is_none();
                let name_there = imported.unwrap_or(name);
                let to = ReExport { file: target, name: name_there, is_module };
                // A module in Python can import a name in two ways, and the first one
                // that leads into the project counts.
                let is_second = target.is_none() || row.text(5)? == INTERNAL;
                match self.named.entry((file, name)) {
                    Entry::Occupied(known) if is_second && known.get().file.is_some() => {}
                    entry => {
                        entry.insert_entry(to);
                    }
                }
            } else {
                self.local.insert((file, name), imported.unwrap_or(name));
            }
        }
        let is_chosen = files.condition("n.file_path");
        let mut statement = db.prepare_cached(&format!("{IN_NAMESPACE} AND {is_chosen}"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            self.in_namespace.insert((row.file(0, texts)?, row.name(1, texts)?));
        }
        Ok(())
    }

    pub(crate) fn is_in_namespace(&self, file: File, name: Name) -> bool {
        self.loaded.look(file);
        self.in_namespace.contains(&(file, name))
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
                let mut push = |target| queue.push(((target, name), depth + 1));
                if targets.len() <= FEW || !self.loaded.is_whole {
                    targets.iter().copied().for_each(push);
                    continue;
                }
                // A barrel can have thousands. All others don't have the name.
                let publishers = self.publishers.get(&name).into_iter().flatten().copied();
                publishers
                    .filter(|&publisher| self.star_links.contains(&(file, publisher)))
                    .for_each(&mut push);
                self.deeper_targets(file, targets).iter().copied().for_each(push);
            } else if let Some(&declarations) = self.declared_in.get(&file) {
                // A `.js` has no types.
                queue.push(((declarations, name), depth + 1));
            }
        }
        origin
    }

    fn deeper_targets(&self, file: File, targets: &[File]) -> Rc<[File]> {
        let find = || targets.iter().copied().filter(|target| self.stars.contains_key(target));
        Rc::clone(self.deeper.borrow_mut().entry(file).or_insert_with(|| find().collect()))
    }
}
