//! Which file is which module of which crate. A file can be a part of several: the
//! library and the program of a package may both say `mod lines;`, and many tests
//! share `tests/common/mod.rs`.

use rustc_hash::FxHashMap;

use crate::packages::{Packages, join};
use crate::rows::{Name, Sources};

/// A module of a crate.
#[derive(Debug)]
pub(crate) struct Module {
    /// What it declares.
    pub(crate) space: usize,
    pub(crate) parent: Option<usize>,
    /// The first module of its crate.
    pub(crate) root: usize,
    pub(crate) children: FxHashMap<Name, Vec<usize>>,
    /// Its `mod` line has `#[macro_use]`.
    pub(crate) has_macro_use: bool,
}

#[derive(Debug, Default)]
pub(crate) struct Tree {
    pub(crate) modules: Vec<Module>,
    /// The modules that a space is.
    pub(crate) of_space: Vec<Vec<usize>>,
    /// The first module of each library, by the package.
    pub(crate) libraries: Vec<Option<usize>>,
    /// The package of each crate, by its first module.
    pub(crate) packages: FxHashMap<usize, usize>,
}

struct Builder<'a> {
    sources: &'a Sources,
    /// The lines of each file.
    lines: Vec<Vec<usize>>,
    tree: Tree,
}

impl Tree {
    pub(crate) fn build(sources: &Sources, packages: &Packages) -> Self {
        let mut lines = vec![Vec::new(); sources.files.len()];
        for (at, line) in sources.lines.iter().enumerate() {
            lines[line.file].push(at);
        }
        let tree = Self {
            of_space: vec![Vec::new(); sources.spaces.len()],
            libraries: vec![None; packages.0.len()],
            ..Self::default()
        };
        let mut builder = Builder { sources, lines, tree };
        for (file, path) in sources.files.iter().enumerate() {
            let Some(package) = packages.around(path) else { continue };
            if packages.0[package].is_root(path) {
                builder.add_root(file, package, packages);
            }
        }
        // A macro may write the `mod` line of a file, or it is one of another build.
        // Then its place says which module it is.
        for file in 0..sources.files.len() {
            if builder.tree.of_space[file].is_empty() {
                builder.add_by_place(file, packages);
            }
        }
        builder.tree
    }
}

impl Builder<'_> {
    fn add_root(&mut self, file: usize, package: usize, packages: &Packages) {
        let root = self.add(file, None, true);
        self.tree.packages.insert(root, package);
        if self.sources.files[file] == packages.0[package].library_file {
            self.tree.libraries[package] = Some(root);
        }
    }

    /// The module of a file, with all below it. `is_folder`: its children stand beside
    /// it, and not in a folder with its name.
    fn add(&mut self, file: usize, parent: Option<usize>, is_folder: bool) -> usize {
        let module = self.add_space(file, parent);
        let path = &self.sources.files[file];
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
        let folder = if is_folder || name == "mod.rs" {
            folder.to_owned()
        } else {
            join(folder, name.trim_end_matches(".rs"))
        };
        for line in self.lines[file].clone() {
            self.add_line(module, line, &folder);
        }
        module
    }

    /// Also the modules that are written in it.
    fn add_space(&mut self, space: usize, parent: Option<usize>) -> usize {
        let module = self.tree.modules.len();
        let root = parent.map_or(module, |parent| self.tree.modules[parent].root);
        self.tree.modules.push(Module {
            space,
            parent,
            root,
            children: FxHashMap::default(),
            has_macro_use: false,
        });
        self.tree.of_space[space].push(module);
        for &(name, inner) in &self.sources.spaces[space].inner {
            let child = self.add_space(inner, Some(module));
            self.tree.modules[module].children.entry(name).or_default().push(child);
        }
        module
    }

    fn add_line(&mut self, module: usize, line: usize, folder: &str) {
        let line = &self.sources.lines[line];
        let Some((name, within)) = line.names.split_last() else { return };
        let mut parent = module;
        let mut folder = folder.to_owned();
        for outer in within {
            let Some(inner) = self.tree.modules[parent].children.get(outer) else { return };
            parent = inner[0];
            folder = join(&folder, self.sources.names.text(*outer));
        }
        let file = if let Some(path) = &line.path {
            let own = &self.sources.files[line.file];
            let beside = own.rsplit_once('/').map_or("", |(folder, _)| folder);
            let start = if within.is_empty() { beside } else { &folder };
            self.sources.file(&join(start, path)).map(|file| (file, true))
        } else {
            let stem = join(&folder, self.sources.names.text(*name));
            let beside = self.sources.file(&format!("{stem}.rs")).map(|file| (file, false));
            beside.or_else(|| Some((self.sources.file(&format!("{stem}/mod.rs"))?, true)))
        };
        if let Some((file, is_folder)) = file.filter(|(file, _)| !self.is_inside(parent, *file)) {
            let child = self.add(file, Some(parent), is_folder);
            self.tree.modules[child].has_macro_use = line.has_macro_use;
            self.tree.modules[parent].children.entry(*name).or_default().push(child);
        }
    }

    /// `mod` lines can lead in a circle.
    fn is_inside(&self, module: usize, file: usize) -> bool {
        let mut around = std::iter::successors(Some(module), |&at| self.tree.modules[at].parent);
        around.any(|at| self.sources.spaces[self.tree.modules[at].space].file == file)
    }

    fn add_by_place(&mut self, file: usize, packages: &Packages) {
        let path = &self.sources.files[file];
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
        let is_folder = name == "mod.rs";
        let of_parent =
            if is_folder { folder.rsplit_once('/').map_or("", |(up, _)| up) } else { folder };
        let around = [format!("{of_parent}/mod.rs"), format!("{of_parent}.rs")];
        let around = around.iter().find_map(|path| self.sources.file(path));
        let mut parent = around.and_then(|file| self.tree.of_space[file].first().copied());
        if parent.is_none() {
            let library = packages.around(path).and_then(|package| self.tree.libraries[package]);
            parent = library.filter(|&library| {
                let space = self.tree.modules[library].space;
                let own = &self.sources.files[self.sources.spaces[space].file];
                own.rsplit_once('/').map_or("", |(folder, _)| folder) == of_parent
            });
        }
        let module = self.add(file, parent, is_folder);
        match parent {
            Some(parent) => {
                let stem = if is_folder {
                    folder.rsplit('/').next().unwrap_or(folder)
                } else {
                    name.trim_end_matches(".rs")
                };
                let name = self.sources.names.find(stem);
                self.tree.modules[parent].children.entry(name).or_default().push(module);
            }
            None => {
                if let Some(package) = packages.around(path) {
                    self.tree.packages.insert(module, package);
                }
            }
        }
    }
}
