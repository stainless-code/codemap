//! Files that import each other in a circle: first those that load each other
//! at once, then with `import()`, then with links that only bring types.

use std::collections::BTreeMap;

use codemap_text::count;
use rusqlite::{Connection, params};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::export_graph::ExportGraph;
use crate::loading_links::{Link, loading_links};

/// The strongest first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Strength {
    Static,
    Lazy,
    Type,
}

#[derive(Clone, Copy)]
struct Edge {
    to: usize,
    strength: Strength,
    /// No import names it: Python runs it on the way to another module.
    is_package: bool,
}

struct Graph {
    files: Vec<String>,
    edges: Vec<Vec<Edge>>,
}

/// What a search for a cycle writes down for each file. All of them share it,
/// because a large cycle has one search for each of its files.
struct Search {
    /// Valid if the file was seen from the start of this search. No two searches
    /// have the same start.
    came_by: Vec<(usize, Edge)>,
    seen_from: Vec<usize>,
    queue: Vec<usize>,
}

impl Search {
    fn new(files: usize) -> Self {
        let nowhere = (0, Edge { to: 0, strength: Strength::Static, is_package: false });
        Self { came_by: vec![nowhere; files], seen_from: vec![usize::MAX; files], queue: vec![] }
    }
}

impl Edge {
    fn is_imported_at_once(&self) -> bool {
        self.strength == Strength::Static && !self.is_package
    }
}

impl Strength {
    const ALL: [Self; 3] = [Self::Static, Self::Lazy, Self::Type];

    fn name(self) -> &'static str {
        match self {
            Self::Static => "static",
            Self::Lazy => "lazy",
            Self::Type => "type",
        }
    }

    fn arrow(self) -> &'static str {
        match self {
            Self::Static => " -> ",
            Self::Lazy => " -lazy-> ",
            Self::Type => " -type-> ",
        }
    }
}

/// Fills `module_cycles`.
pub(crate) fn write_cycles(
    db: &Connection,
    exports: &ExportGraph,
    keeps_type_imports: impl Fn(&str) -> bool,
) -> rusqlite::Result<()> {
    let mut graph = Graph::load(db)?;
    graph.add_packages(db)?;
    graph.keep_only_cycles();
    graph.find_type_links(db, exports, keeps_type_imports)?;
    let mut insert = db.prepare(
        "INSERT INTO module_cycles (file_path, cycle_id, cycle_size, kind, path)
         VALUES (?, ?, ?, ?, ?)",
    )?;
    let mut is_listed = vec![false; graph.files.len()];
    let mut search = Search::new(graph.files.len());
    let mut cycle = 0;
    for strength in Strength::ALL {
        for members in graph.components(strength) {
            let added: Vec<usize> =
                members.iter().copied().filter(|file| !is_listed[*file]).collect();
            if members.len() < 2 || added.is_empty() {
                continue;
            }
            cycle += 1;
            for file in added {
                is_listed[file] = true;
                insert.execute(params![
                    graph.files[file],
                    cycle,
                    count(members.len()),
                    strength.name(),
                    graph.path_of(&graph.shortest_cycle(file, strength, &mut search), file),
                ])?;
            }
        }
    }
    Ok(())
}

impl Graph {
    fn load(db: &Connection) -> rusqlite::Result<Self> {
        let mut graph = Self { files: Vec::new(), edges: Vec::new() };
        let mut places = FxHashMap::default();
        let mut place_of = |graph: &mut Self, file: String| {
            *places.entry(file).or_insert_with_key(|file| {
                graph.files.push(file.clone());
                graph.edges.push(Vec::new());
                graph.files.len() - 1
            })
        };
        // Files of one package in Go always load together, so there is no circle in it.
        let mut statement = db.prepare(
            "SELECT from_path, to_path, kind = 'dynamic' FROM dependencies
             WHERE from_path <> to_path AND kind <> 'package' ORDER BY 1, 2",
        )?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let from = place_of(&mut graph, row.get(0)?);
            let to = place_of(&mut graph, row.get(1)?);
            let strength = if row.get(2)? { Strength::Lazy } else { Strength::Static };
            graph.edges[from].push(Edge { to, strength, is_package: false });
        }
        Ok(graph)
    }

    /// Python runs the `__init__.py` of each package on the way to a module, from the
    /// outermost one. Those around the file with the import run already.
    fn add_packages(&mut self, db: &Connection) -> rusqlite::Result<()> {
        let mut statement = db.prepare(
            "SELECT i.file_path, i.resolved_path, i.is_type_only, i.kind = 'lazy'
             FROM files f CROSS JOIN imports i ON i.file_path = f.path
             WHERE f.language = 'python' AND i.resolved_path IS NOT NULL",
        )?;
        let files = self.files.iter().enumerate();
        let place_of: FxHashMap<&str, usize> =
            files.map(|(place, file)| (file.as_str(), place)).collect();
        let mut added = BTreeMap::new();
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let (file, module) = (row.get_ref(0)?.as_str()?, row.get_ref(1)?.as_str()?);
            let strength = match (row.get(2)?, row.get(3)?) {
                (true, _) => Strength::Type,
                (false, true) => Strength::Lazy,
                (false, false) => Strength::Static,
            };
            let Some(from) = place_of.get(file) else { continue };
            for (end, _) in module.match_indices('/') {
                let folder = &module[..=end];
                let package = format!("{folder}__init__.py");
                if file.starts_with(folder) || package == module {
                    continue;
                }
                // Without an import of its own, it's in no cycle.
                if let Some(to) = place_of.get(package.as_str()) {
                    let known = added.entry((*from, *to)).or_insert(strength);
                    *known = strength.min(*known);
                }
            }
        }
        for ((from, to), strength) in added {
            self.edges[from].push(Edge { to, strength, is_package: true });
        }
        Ok(())
    }

    /// Most files are in no cycle, and stronger cycles lie within weaker ones.
    fn keep_only_cycles(&mut self) {
        let mut component_of = vec![0; self.files.len()];
        for (component, members) in self.components(Strength::Type).iter().enumerate() {
            for file in members {
                component_of[*file] = component;
            }
        }
        for (from, edges) in self.edges.iter_mut().enumerate() {
            edges.retain(|edge| component_of[edge.to] == component_of[from]);
        }
    }

    fn find_type_links(
        &mut self,
        db: &Connection,
        exports: &ExportGraph,
        keeps_type_imports: impl Fn(&str) -> bool,
    ) -> rusqlite::Result<()> {
        let link = |from: usize, edge: &Edge| -> Link {
            (self.files[from].clone(), self.files[edge.to].clone())
        };
        let edges = self.edges.iter().enumerate();
        let links = edges
            .flat_map(|(from, edges)| edges.iter().map(move |edge| (from, edge)))
            .filter(|(_, edge)| edge.is_imported_at_once())
            .map(|(from, edge)| link(from, edge))
            .collect();
        let loading = loading_links(db, exports, &links, keeps_type_imports)?;
        if loading.len() == links.len() {
            return Ok(());
        }
        let lazy = db
            .prepare(
                "SELECT DISTINCT file_path, resolved_path FROM dynamic_imports
                 WHERE source_kind <> 'type' AND resolved_path IS NOT NULL
                 UNION SELECT file_path, resolved_path FROM imports
                 WHERE kind = 'lazy' AND is_type_only = 0 AND resolved_path IS NOT NULL",
            )?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<FxHashSet<Link>>>()?;
        let files = &self.files;
        for (from, edges) in self.edges.iter_mut().enumerate() {
            for edge in edges.iter_mut().filter(|edge| edge.is_imported_at_once()) {
                let link = (files[from].clone(), files[edge.to].clone());
                if !loading.contains(&link) {
                    edge.strength =
                        if lazy.contains(&link) { Strength::Lazy } else { Strength::Type };
                }
            }
        }
        Ok(())
    }

    /// Tarjan's algorithm over links that are at least as strong as `weakest`.
    /// Without recursion, because the graphs are deep.
    fn components(&self, weakest: Strength) -> Vec<Vec<usize>> {
        const UNSEEN: usize = usize::MAX;
        let mut index = vec![UNSEEN; self.files.len()];
        let mut lowest = vec![UNSEEN; self.files.len()];
        let mut is_open = vec![false; self.files.len()];
        let mut open = Vec::new();
        let mut components = Vec::new();
        let mut seen = 0;
        for start in 0..self.files.len() {
            if index[start] != UNSEEN {
                continue;
            }
            // A file, and how many of its edges are done.
            let mut work = vec![(start, 0)];
            while let Some((file, done)) = work.last_mut() {
                let file = *file;
                if *done == 0 && index[file] == UNSEEN {
                    index[file] = seen;
                    lowest[file] = seen;
                    seen += 1;
                    open.push(file);
                    is_open[file] = true;
                }
                if let Some(edge) = self.edges[file].get(*done) {
                    *done += 1;
                    if edge.strength > weakest {
                        continue;
                    }
                    if index[edge.to] == UNSEEN {
                        work.push((edge.to, 0));
                    } else if is_open[edge.to] {
                        lowest[file] = lowest[file].min(index[edge.to]);
                    }
                    continue;
                }
                work.pop();
                if let Some((parent, _)) = work.last() {
                    lowest[*parent] = lowest[*parent].min(lowest[file]);
                }
                if lowest[file] == index[file] {
                    let first = open.iter().rposition(|member| *member == file);
                    let mut members = open.split_off(first.expect("it is still open"));
                    members.reverse();
                    for member in &members {
                        is_open[*member] = false;
                    }
                    components.push(members);
                }
            }
        }
        components
    }

    /// The edges from `start` back to it.
    fn shortest_cycle(&self, start: usize, weakest: Strength, search: &mut Search) -> Vec<Edge> {
        let Search { came_by, seen_from, queue } = search;
        queue.clear();
        queue.push(start);
        let mut next = 0;
        while let Some(from) = queue.get(next).copied() {
            next += 1;
            for edge in self.edges[from].iter().filter(|edge| edge.strength <= weakest) {
                if seen_from[edge.to] == start {
                    continue;
                }
                seen_from[edge.to] = start;
                came_by[edge.to] = (from, *edge);
                if edge.to != start {
                    queue.push(edge.to);
                    continue;
                }
                let mut steps = Vec::new();
                let mut at = start;
                loop {
                    let (from, edge) = came_by[at];
                    steps.push(edge);
                    at = from;
                    if at == start {
                        break;
                    }
                }
                steps.reverse();
                return steps;
            }
        }
        Vec::new()
    }

    fn path_of(&self, steps: &[Edge], start: usize) -> String {
        let mut path = self.files[start].clone();
        for Edge { to, strength, .. } in steps {
            path.push_str(strength.arrow());
            path.push_str(&self.files[*to]);
        }
        path
    }
}
