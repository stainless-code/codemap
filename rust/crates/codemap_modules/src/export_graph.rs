//! What each file exports, and through which files a name goes until it
//! reaches the one that declares it.

use std::cell::{OnceCell, RefCell};
use std::rc::Rc;

use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;
type FxIndexSet<T> = IndexSet<T, FxBuildHasher>;

/// A path or a name.
pub(crate) type Text = u32;

const MAX_HOPS: u32 = 10;

pub struct ExportGraph {
    texts: FxIndexSet<String>,
    default: Text,
    star: Text,
    /// Of each file: the exported name, and the name inside of the file.
    local: FxIndexMap<Text, FxIndexMap<Text, Text>>,
    /// `export { a } from`, `export * as a from`
    named: FxIndexMap<Text, FxIndexMap<Text, ReExport>>,
    /// `export * from`. Empty if it leads to no file of the project.
    stars: FxIndexMap<Text, FxIndexSet<Text>>,
    exporters: FxHashMap<Text, Vec<Text>>,
    reaches: RefCell<FxHashMap<Text, Rc<Reach>>>,
    routes: RefCell<FxHashMap<Text, Rc<Routes>>>,
}

struct ReExport {
    file: Option<Text>,
    name: Text,
    is_whole_module: bool,
}

/// All files that a file exports from with `*`, also over others.
struct Reach {
    files: FxIndexSet<Text>,
    /// How far away the last one is that has a `*` itself.
    last_star: Option<u32>,
}

/// Which `*` of a barrel leads to a name.
struct Routes {
    branches: Vec<(Text, Rc<Reach>)>,
    /// The most hops to a file with a `*`.
    last_star: u32,
    /// The branches that reach a file. A barrel can have thousands of them.
    reaching: OnceCell<FxHashMap<Text, Vec<usize>>>,
}

/// Where a name comes from.
#[derive(Clone, Copy)]
pub(crate) struct Origin {
    pub(crate) file: Text,
    pub(crate) name: Text,
    pub(crate) hops: u32,
    /// The way was lost, and this is the last place that is known.
    pub(crate) is_truncated: bool,
}

#[derive(Clone, Copy)]
struct Step {
    file: Text,
    name: Text,
    hops: u32,
}

struct Row {
    file: String,
    name: String,
    is_re_export: bool,
    target: Option<String>,
    imported_name: Option<String>,
}

const COLUMNS: &str = "
    e.file_path, e.name, e.is_re_export = 1 AND ifnull(e.re_export_source, '') <> '',
    e.re_export_resolved_path, e.re_export_imported_name";

impl Row {
    fn read(row: &rusqlite::Row) -> rusqlite::Result<Self> {
        Ok(Self {
            file: row.get(0)?,
            name: row.get(1)?,
            is_re_export: row.get(2)?,
            target: row.get(3)?,
            imported_name: row.get(4)?,
        })
    }
}

impl ExportGraph {
    pub fn load(db: &Connection) -> rusqlite::Result<Self> {
        let mut graph = Self::empty();
        let mut statement =
            db.prepare(&format!("SELECT {COLUMNS} FROM exports e ORDER BY e.id"))?;
        for row in statement.query_map([], Row::read)? {
            graph.add(&row?);
        }
        graph.index_exporters();
        Ok(graph)
    }

    /// Only what somebody needs to find the origin of a name from these files.
    pub(crate) fn load_behind(db: &Connection, files: FxHashSet<String>) -> rusqlite::Result<Self> {
        let mut graph = Self::empty();
        let mut statement = db.prepare(&format!(
            "SELECT {COLUMNS} FROM json_each(?) wanted
             CROSS JOIN exports e ON e.file_path = wanted.value ORDER BY e.id"
        ))?;
        let mut seen = files.clone();
        let mut frontier = files;
        while !frontier.is_empty() {
            let wanted = serde_json::Value::from_iter(std::mem::take(&mut frontier)).to_string();
            for row in statement.query_map([wanted], Row::read)? {
                let row = row?;
                graph.add(&row);
                frontier.extend(row.target.filter(|target| seen.insert(target.clone())));
            }
        }
        Ok(graph)
    }

    fn empty() -> Self {
        let mut texts = FxIndexSet::default();
        let default = add(&mut texts, "default");
        let star = add(&mut texts, "*");
        Self {
            texts,
            default,
            star,
            local: FxIndexMap::default(),
            named: FxIndexMap::default(),
            stars: FxIndexMap::default(),
            exporters: FxHashMap::default(),
            reaches: RefCell::default(),
            routes: RefCell::default(),
        }
    }

    fn add(&mut self, row: &Row) {
        let file = add(&mut self.texts, &row.file);
        let name = add(&mut self.texts, &row.name);
        let inner = row.imported_name.as_ref().map_or(name, |name| add(&mut self.texts, name));
        if !row.is_re_export {
            self.local.entry(file).or_default().insert(name, inner);
            return;
        }
        let target = row.target.as_ref().map(|target| add(&mut self.texts, target));
        if name == self.star {
            self.stars.entry(file).or_default().extend(target);
            return;
        }
        let export =
            ReExport { file: target, name: inner, is_whole_module: row.imported_name.is_none() };
        self.named.entry(file).or_default().insert(name, export);
    }

    fn index_exporters(&mut self) {
        let local =
            self.local.iter().flat_map(|(file, names)| names.keys().map(|name| (*file, *name)));
        let named =
            self.named.iter().flat_map(|(file, names)| names.keys().map(|name| (*file, *name)));
        for (file, name) in local.chain(named) {
            self.exporters.entry(name).or_default().push(file);
        }
    }

    pub(crate) fn text(&self, text: Text) -> &str {
        &self.texts[text as usize]
    }

    fn find(&self, text: &str) -> Option<Text> {
        self.texts.get_index_of(text).map(id)
    }

    fn exports(&self, file: Text, name: Text) -> bool {
        self.local.get(&file).is_some_and(|names| names.contains_key(&name))
            || self.named.get(&file).is_some_and(|names| names.contains_key(&name))
    }

    /// Every name that a file exports without declaring it, and its origin.
    pub(crate) fn re_exports(&self) -> Vec<(Text, Text, Origin)> {
        let mut found = Vec::new();
        for (file, names) in &self.named {
            for name in names.keys() {
                found.extend(self.origin(*file, *name).map(|origin| (*file, *name, origin)));
            }
        }
        for (file, targets) in &self.stars {
            if targets.is_empty() {
                let lost = Origin { file: *file, name: self.star, hops: 0, is_truncated: true };
                found.push((*file, self.star, lost));
                continue;
            }
            for name in self.names_through_stars(*file) {
                if !self.exports(*file, name) {
                    found.extend(self.origin(*file, name).map(|origin| (*file, name, origin)));
                }
            }
        }
        found
    }

    fn names_through_stars(&self, file: Text) -> FxIndexSet<Text> {
        let routes = self.routes_of(file);
        routes.branches.iter().flat_map(|(_, reach)| self.names_in(reach)).collect()
    }

    /// `export *` leaves out `default`.
    fn names_in(&self, reach: &Reach) -> impl Iterator<Item = Text> {
        reach
            .files
            .iter()
            .flat_map(|file| {
                let local = self.local.get(file).into_iter().flat_map(FxIndexMap::keys);
                local.chain(self.named.get(file).into_iter().flat_map(FxIndexMap::keys))
            })
            .copied()
            .filter(|name| *name != self.default)
    }

    fn reach_of(&self, target: Text) -> Rc<Reach> {
        if let Some(reach) = self.reaches.borrow().get(&target) {
            return Rc::clone(reach);
        }
        let mut files = FxIndexSet::from_iter([target]);
        let mut last_star = None;
        let mut level = 0..1;
        for hops in 0..MAX_HOPS {
            for place in level.clone() {
                let branches = self.stars.get(&files[place]).filter(|stars| !stars.is_empty());
                let Some(branches) = branches else {
                    continue;
                };
                last_star = Some(hops);
                if hops < MAX_HOPS - 1 {
                    files.extend(branches);
                }
            }
            level = level.end..files.len();
        }
        let reach = Rc::new(Reach { files, last_star });
        self.reaches.borrow_mut().insert(target, Rc::clone(&reach));
        reach
    }

    fn routes_of(&self, file: Text) -> Rc<Routes> {
        if let Some(routes) = self.routes.borrow().get(&file) {
            return Rc::clone(routes);
        }
        let targets = self.stars.get(&file).into_iter().flatten();
        let branches: Vec<_> = targets.map(|target| (*target, self.reach_of(*target))).collect();
        let last_stars = branches.iter().filter_map(|(_, reach)| reach.last_star);
        let last_star = last_stars.max().map_or(0, |hops| hops + 1);
        let routes = Rc::new(Routes { branches, last_star, reaching: OnceCell::new() });
        self.routes.borrow_mut().insert(file, Rc::clone(&routes));
        routes
    }

    /// In their order. The others can't have the name.
    fn branches_to(&self, routes: &Routes, name: Text) -> Vec<Text> {
        let reaching = routes.reaching.get_or_init(|| {
            let mut reaching: FxHashMap<Text, Vec<usize>> = FxHashMap::default();
            for (place, (_, reach)) in routes.branches.iter().enumerate() {
                for file in &reach.files {
                    reaching.entry(*file).or_default().push(place);
                }
            }
            reaching
        });
        let exporters = self.exporters.get(&name).into_iter().flatten();
        let mut places: Vec<usize> =
            exporters.filter_map(|exporter| reaching.get(exporter)).flatten().copied().collect();
        places.sort_unstable();
        places.dedup();
        places.into_iter().map(|place| routes.branches[place].0).collect()
    }

    /// `None` if nobody knows the name.
    pub(crate) fn find_origin(&self, file: &str, name: &str) -> Option<Origin> {
        self.origin(self.find(file)?, self.find(name)?)
    }

    /// `None` if the name has two origins.
    fn origin(&self, file: Text, name: Text) -> Option<Origin> {
        let start = Step { file, name, hops: 0 };
        // A pruned walk can miss a shortcut to the last hop, or end in another place.
        match self.walk(start, true) {
            Walk::Pruned => match self.walk(start, false) {
                Walk::End(origin) => Some(origin),
                Walk::Pruned | Walk::Ambiguous => None,
            },
            Walk::End(origin) => Some(origin),
            Walk::Ambiguous => None,
        }
    }

    fn walk(&self, start: Step, may_prune: bool) -> Walk {
        let mut queue = vec![start];
        let mut visited = FxHashSet::default();
        let mut origin: Option<Step> = None;
        let mut incomplete: Option<Step> = None;
        let mut is_pruned = false;
        let mut is_cut_off = false;
        let mut next = 0;
        while let Some(step) = queue.get(next).copied() {
            next += 1;
            let Step { file, name, hops } = step;
            if !visited.insert((file, name)) {
                continue;
            }
            let re_export = self.named.get(&file).and_then(|names| names.get(&name));
            if let Some(reached) = self.reached(step, re_export) {
                match origin {
                    Some(known) if (known.file, known.name) != (reached.file, reached.name) => {
                        return Walk::Ambiguous;
                    }
                    Some(_) => {}
                    None => origin = Some(reached),
                }
                continue;
            }
            if let Some(re_export) = re_export {
                match re_export.file {
                    Some(file) if hops < MAX_HOPS => {
                        queue.push(Step { file, name: re_export.name, hops: hops + 1 });
                    }
                    file => {
                        incomplete.get_or_insert(step);
                        is_cut_off |= file.is_some();
                    }
                }
                continue;
            }
            let targets = self.stars.get(&file).filter(|_| name != self.default);
            let Some(targets) = targets.filter(|targets| !targets.is_empty()) else {
                continue;
            };
            if hops >= MAX_HOPS {
                incomplete.get_or_insert(step);
                is_cut_off = true;
                continue;
            }
            // Walk every branch that could reach the last hop.
            let routes = may_prune
                .then(|| self.routes_of(file))
                .filter(|routes| hops + routes.last_star < MAX_HOPS);
            let branches = routes.map_or_else(
                || targets.iter().copied().collect(),
                |routes| self.branches_to(&routes, name),
            );
            is_pruned |= branches.len() < targets.len();
            queue.extend(branches.into_iter().map(|file| Step { file, name, hops: hops + 1 }));
        }
        if is_pruned && (is_cut_off || (incomplete.is_none() && origin.is_none())) {
            return Walk::Pruned;
        }
        let is_truncated = origin.is_none() || incomplete.is_some();
        let Step { file, name, hops } =
            incomplete.or(origin).or_else(|| queue.pop()).unwrap_or(start);
        Walk::End(Origin { file, name, hops, is_truncated })
    }

    /// The file declares the name, or the name is a whole module.
    fn reached(&self, step: Step, re_export: Option<&ReExport>) -> Option<Step> {
        if let Some(name) = self.local.get(&step.file).and_then(|names| names.get(&step.name)) {
            return Some(Step { name: *name, ..step });
        }
        let whole = re_export.filter(|re_export| re_export.is_whole_module)?;
        Some(Step { file: whole.file?, name: self.star, hops: step.hops + 1 })
    }
}

enum Walk {
    End(Origin),
    Ambiguous,
    /// Only the walk over all branches can tell.
    Pruned,
}

fn add(texts: &mut FxIndexSet<String>, text: &str) -> Text {
    id(texts.get_index_of(text).unwrap_or_else(|| texts.insert_full(text.to_owned()).0))
}

fn id(place: usize) -> Text {
    Text::try_from(place).expect("fewer than 4 billion names")
}
