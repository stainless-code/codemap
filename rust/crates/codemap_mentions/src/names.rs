//! Which file a name in a text means.

use std::sync::{Arc, Mutex};

use codemap_glob::Globs;
use codemap_js::has_script_parts;
use codemap_modules::load_patterns::{NameTest, package_of};
use codemap_modules::paths::{folder_of, join, name_of, normalize};
use codemap_text::has_python_ending;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::{Mention, Paths};

/// Naming one of these says nothing about a file in it.
pub(crate) const ORDINARY: [&str; 9] =
    ["app", "apps", "examples", "lib", "node_modules", "packages", "source", "src", "test"];

type Lists = FxHashMap<String, Vec<String>>;
type Known = Mutex<FxHashMap<String, Paths>>;

/// The files that nobody imports, and all others with the same name, because a
/// text can mean those.
pub(crate) struct Names {
    unlinked: FxHashSet<String>,
    /// In the order of the index, for the patterns.
    in_order: Vec<String>,
    /// The names that are looked for, without an ending.
    sought: FxHashSet<String>,
    /// Those of folders with an `index` that is looked for.
    folders: FxHashSet<String>,
    by_stem: Lists,
    /// The path and `/` with its stem.
    by_name: FxHashMap<String, Vec<(String, String)>>,
    packages: FxHashSet<String>,
    tests: FxHashSet<String>,
    /// What each file imports, if that leads somewhere.
    imports: FxHashMap<String, FxHashSet<String>>,
    /// Many files ask for the same pattern.
    by_glob: Known,
    /// Or for the files around the same variable.
    between: Known,
}

/// Patterns for one use. The first place with a file counts.
pub(crate) struct Fitting {
    pub(crate) places: Vec<Vec<String>>,
    pub(crate) is_named: Option<NameTest>,
}

impl Names {
    pub(crate) fn read(db: &Connection, unlinked: Vec<String>) -> rusqlite::Result<Self> {
        let mut names = Self {
            sought: unlinked.iter().map(|path| name_of(stem_of(path)).to_owned()).collect(),
            folders: unlinked
                .iter()
                .filter(|path| name_of(stem_of(path)) == "index")
                .map(|path| name_of(folder_of(path)).to_owned())
                .collect(),
            unlinked: unlinked.iter().cloned().collect(),
            in_order: unlinked,
            by_stem: Lists::default(),
            by_name: FxHashMap::default(),
            packages: FxHashSet::default(),
            tests: FxHashSet::default(),
            imports: FxHashMap::default(),
            by_glob: Mutex::default(),
            between: Mutex::default(),
        };
        if names.is_empty() {
            return Ok(names);
        }
        let mut files = db.prepare("SELECT path FROM files")?;
        for path in files.query_map([], |row| row.get::<_, String>(0))? {
            names.add(path?);
        }
        if !names.folders.is_empty() {
            let mut tests = db.prepare("SELECT path FROM test_files")?;
            names.tests =
                tests.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
        }
        let mut imports = db.prepare(
            "SELECT file_path, source FROM imports WHERE resolved_path IS NOT NULL
             UNION ALL
             SELECT file_path, re_export_source FROM exports
             WHERE re_export_resolved_path IS NOT NULL",
        )?;
        let mut rows = imports.query([])?;
        while let Some(row) = rows.next()? {
            let source: String = row.get(1)?;
            // An import of another file is no reason to look further.
            if names.sought.contains(name_of(stem_of(&source))) {
                names.imports.entry(row.get(0)?).or_default().insert(source);
            }
        }
        Ok(names)
    }

    fn add(&mut self, path: String) {
        if matches!(name_of(&path), "package.json" | "deno.json" | "deno.jsonc") {
            self.packages.insert(folder_of(&path).to_owned());
        }
        let stem = stem_of(&path);
        let name = name_of(stem);
        if stem.len() == path.len() || !self.sought.contains(name) {
            return;
        }
        let entry = (path.clone(), format!("/{stem}"));
        self.by_name.entry(name.to_owned()).or_default().push(entry);
        self.by_stem.entry(stem.to_owned()).or_default().push(path);
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.unlinked.is_empty()
    }

    pub(crate) fn is_sought(&self, name: &str) -> bool {
        self.sought.contains(stem_of(without_punctuation(name)))
    }

    /// Whether an `index` in a folder with this name is looked for.
    pub(crate) fn is_sought_folder(&self, name: &str) -> bool {
        !ORDINARY.contains(&name) && self.folders.contains(name)
    }

    /// Whether strings there are often titles, such as `"Core/Tree"` in Storybook and
    /// `describe("parts/Tree")` in a test.
    pub(crate) fn has_titles(&self, path: &str) -> bool {
        self.tests.contains(path) || name_of(path).contains(".stories.")
    }

    /// `src/add/index.ts` for `"./src/add"`, or `theme/Page/index.ts` for
    /// `"@theme/Page"`, if only one file fits.
    pub(crate) fn index_of(&self, folder: &str, named_in: &str) -> Paths {
        let folder = folder.trim_end_matches('/');
        let mut found = if folder.starts_with('.') {
            self.at(&join(folder_of(named_in), &format!("{folder}/index")))
        } else {
            // The first part of an alias has another name than its folder.
            let end = match folder.split_once('/') {
                Some((alias, rest)) if alias.starts_with(['@', '~', '#']) => rest,
                Some((_, rest)) if !rest.is_empty() => folder,
                _ => return Paths::default(),
            };
            let home = self.package_of(named_in);
            let mut found = self.files_ending_with(&format!("{end}/index"));
            found.retain(|path| self.package_of(path) == home);
            found
        };
        if found.len() != 1 {
            return Paths::default();
        }
        found.retain(|path| self.unlinked.contains(path) && path != named_in);
        found.into()
    }

    /// The folder of the nearest manifest.
    pub(crate) fn package_of<'a>(&self, path: &'a str) -> &'a str {
        package_of(path, |folder| self.packages.contains(folder))
    }

    /// The files that `name` means in `named_in`. Nothing for an import, which
    /// the index follows.
    pub(crate) fn files_named(&self, name: &str, named_in: &str) -> Paths {
        let mut found = self.resolve(name, named_in);
        found.retain(|path| self.unlinked.contains(path) && path != named_in);
        if self.is_import(name, named_in) { Paths::default() } else { found.into() }
    }

    /// The files whose path ends with `name`, in the same package or in all, without
    /// those that `files_named` finds. Nothing if there are too many to mean one of
    /// them.
    pub(crate) fn files_that_may_be(&self, name: &str, named_in: &str, in_all: bool) -> Paths {
        const MOST: usize = 5;
        let exact = self.resolve(name, named_in);
        if !in_all && !exact.is_empty() {
            return Paths::default();
        }
        let home = self.package_of(named_in);
        let mut found = self.files_ending_with(name.trim_start_matches(['.', '/']));
        found.retain(|path| in_all || self.package_of(path) == home);
        if found.len() > MOST {
            return Paths::default();
        }
        found.retain(|path| {
            path != named_in
                && self.unlinked.contains(path)
                && !has_python_ending(path)
                && !exact.contains(path)
        });
        found.into()
    }

    /// Whether `named_in` imports something by this name, and the index knows what.
    pub(crate) fn is_import(&self, name: &str, named_in: &str) -> bool {
        self.imports.get(named_in).is_some_and(|sources| sources.contains(name))
    }

    /// Whether this is the name of only one file, in the project or in this package.
    pub(crate) fn is_rare(&self, name: &str, in_package: Option<&str>) -> bool {
        let files = self.by_name.get(name).map_or(&[][..], Vec::as_slice);
        let is_there =
            |path: &str| in_package.is_none_or(|package| self.package_of(path) == package);
        files.iter().filter(|(path, _)| may_mean(name, path) && is_there(path)).count() == 1
    }

    /// Those in the same package, if one folder has them all.
    pub(crate) fn in_one_folder(&self, paths: &[String], named_in: &str) -> Paths {
        let home = self.package_of(named_in);
        let near: Vec<String> =
            paths.iter().filter(|path| self.package_of(path) == home).cloned().collect();
        let folder = near.first().map(|path| folder_of(path));
        let is_one = near.iter().all(|path| Some(folder_of(path)) == folder);
        if is_one { near.into() } else { Paths::default() }
    }

    /// All files below a folder that `path` names, seen from the file, its package or
    /// the project.
    pub(crate) fn files_in_folder(&self, path: &str, named_in: &str) -> Paths {
        for home in [folder_of(named_in), self.package_of(named_in), "."] {
            let folder = join(home, path.trim_end_matches('/'));
            if folder == "." || folder.starts_with("..") || ORDINARY.contains(&name_of(&folder)) {
                continue;
            }
            let start = format!("{folder}/");
            if named_in.starts_with(&start) || self.packages.contains(&folder) {
                continue;
            }
            let found = shared(&self.between, start.clone(), || {
                let below = self.in_order.iter().filter(|path| path.starts_with(&start));
                below.filter(|path| !has_python_ending(path)).cloned().collect()
            });
            if !found.is_empty() {
                return found;
            }
        }
        Paths::default()
    }

    fn resolve(&self, name: &str, named_in: &str) -> Vec<String> {
        let has_ending = stem_of(name).len() < name.len();
        if name.starts_with('/') && !name[1..].contains('/') && !has_ending {
            return Vec::new();
        }
        let in_folder = self.at(&join(folder_of(named_in), name));
        if !in_folder.is_empty() {
            return in_folder;
        }
        let in_project = normalize(&format!("/{name}"))[1..].to_owned();
        let from_root = self.at(&in_project);
        if !from_root.is_empty() {
            return from_root;
        }
        if let Some((first, rest)) = in_project.split_once('/')
            && matches!(first, "build" | "cjs" | "dist" | "esm" | "lib" | "out")
        {
            for source in [&format!("src/{rest}"), rest] {
                let built = self.at(&join(self.package_of(named_in), source));
                if !built.is_empty() {
                    return built;
                }
            }
        }
        let ends: Vec<&str> = if name.contains('/') {
            let shorter = in_project.split_once('/').map_or(&*in_project, |(_, rest)| rest);
            [&*in_project, shorter].into_iter().filter(|end| end.contains('/')).collect()
        } else {
            vec![name]
        };
        for end in ends {
            let everywhere = self.files_ending_with(end);
            let home = self.package_of(named_in);
            let near: Vec<String> =
                everywhere.iter().filter(|path| self.package_of(path) == home).cloned().collect();
            if near.len() == 1 {
                return near;
            }
            let is_path = end.contains('/') || stem_of(end).len() < end.len();
            if near.is_empty() && is_path && !is_script(named_in) && everywhere.len() == 1 {
                return everywhere;
            }
        }
        Vec::new()
    }

    /// This very file, or else those that differ in their ending.
    fn at(&self, path: &str) -> Vec<String> {
        let found = self.by_stem.get(stem_of(path)).map_or(&[][..], Vec::as_slice);
        if found.iter().any(|file| file == path) {
            return vec![path.to_owned()];
        }
        found.iter().filter(|file| may_mean(path, file)).cloned().collect()
    }

    fn files_ending_with(&self, path: &str) -> Vec<String> {
        let end = format!("/{}", stem_of(path));
        let named = self.by_name.get(name_of(stem_of(path))).map_or(&[][..], Vec::as_slice);
        named
            .iter()
            .filter(|(file, stem)| stem.ends_with(&end) && may_mean(path, file))
            .map(|(path, _)| path.clone())
            .collect()
    }

    pub(crate) fn files_fitting(&self, fitting: &Fitting) -> Paths {
        for globs in &fitting.places {
            let found = self.by_glob(globs);
            if !found.is_empty() {
                return match &fitting.is_named {
                    Some(is_named) => {
                        found.iter().filter(|path| is_named.takes(path)).cloned().collect()
                    }
                    None => found,
                };
            }
        }
        Paths::default()
    }

    fn by_glob(&self, globs: &[String]) -> Paths {
        shared(&self.by_glob, globs.join("\n"), || {
            // Reading a pattern takes longer than a look at how it starts.
            let start = globs.first().map_or("", |glob| {
                &glob[..glob.find(['\\', '*', '?', '{', '[', '(']).unwrap_or(glob.len())]
            });
            if !self.in_order.iter().any(|path| path.starts_with(start)) {
                return Paths::default();
            }
            let globs = Globs::new(globs, &[]);
            self.in_order.iter().filter(|path| globs.takes(path)).cloned().collect()
        })
    }

    /// The files that `node word` or a pattern on a command line means.
    pub(crate) fn files_run_by(&self, word: &str, named_in: &str) -> Paths {
        if word.contains(['*', '{']) {
            let start = word.find(['*', '{']).map_or(word, |at| &word[..at]);
            let is_plain =
                |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-');
            // At least one folder in front of it.
            let has_folder = start.match_indices('/').any(|(slash, _)| {
                start[..slash].ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
            });
            if !start.chars().all(is_plain) || !has_folder {
                return Paths::default();
            }
            let folders = [self.package_of(named_in), ".", folder_of(named_in)];
            let places = folders.map(|folder| vec![join(folder, word)]).to_vec();
            return self.files_fitting(&Fitting { places, is_named: None });
        }
        let file = self.files_named(&format!("./{word}"), named_in);
        if !file.is_empty() {
            return file;
        }
        self.files_named(&format!("./{}", join(word, "index")), named_in)
    }

    /// The files between `start` and `end`, for a path with a variable in it.
    pub(crate) fn files_between(&self, start: &str, end: &str, named_in: &str) -> Paths {
        let end = stem_of(end);
        for folder in [folder_of(named_in), self.package_of(named_in), "."] {
            let start = join(folder, start);
            let fits = |path: &&String| {
                let rest = path.strip_prefix(&*start).map(|_| &stem_of(path)[start.len()..]);
                let variable = rest.and_then(|rest| rest.strip_suffix(end));
                variable.is_some_and(|variable| !variable.is_empty() && !variable.contains('/'))
            };
            let is_long_enough = |path: &&String| stem_of(path).len() >= start.len();
            let found = shared(&self.between, format!("{start}\0{end}"), || {
                self.in_order.iter().filter(is_long_enough).filter(fits).cloned().collect()
            });
            if !found.is_empty() {
                return found;
            }
        }
        Paths::default()
    }

    /// `import "@app/pages/home"` for `pages/home/index.ts`, if no alias says
    /// where it leads.
    pub(crate) fn imports_of_folders(&self, db: &Connection) -> rusqlite::Result<Vec<Mention>> {
        let mut statement = db.prepare(
            "SELECT source, file_path AS named_in, line_number AS line FROM imports
             WHERE resolved_path IS NULL AND source LIKE '%/%/%' AND source NOT LIKE '.%'
             UNION
             SELECT re_export_source, file_path, line_start FROM exports
             WHERE re_export_resolved_path IS NULL AND re_export_source LIKE '%/%/%'
               AND re_export_source NOT LIKE '.%'
             UNION
             SELECT source_text, file_path, line_start FROM dynamic_imports
             WHERE source_kind = 'literal' AND resolved_path IS NULL
               AND source_text LIKE '%/%/%' AND source_text NOT LIKE '.%'",
        )?;
        let mut rows = statement.query([])?;
        let mut mentions = Vec::new();
        while let Some(row) = rows.next()? {
            let (source, named_in, line): (String, String, u32) =
                (row.get(0)?, row.get(1)?, row.get(2)?);
            let files = self.files_named(&format!("{source}/index"), &named_in);
            mentions.extend(files.iter().map(|path| Mention {
                path: path.clone(),
                named_in: named_in.clone(),
                line,
                is_note: false,
                is_string: false,
            }));
        }
        Ok(mentions)
    }
}

/// Nobody names a file of Python without its ending. Its module has another name,
/// `app.main`.
fn may_mean(name: &str, file: &str) -> bool {
    !has_python_ending(file) || has_python_ending(name)
}

/// The same list for the same key, also if two threads look at the same time.
fn shared(known: &Known, key: String, find: impl FnOnce() -> Paths) -> Paths {
    let lock = || known.lock().expect("nobody panics with it");
    if let Some(found) = lock().get(&key) {
        return Arc::clone(found);
    }
    let found = find();
    Arc::clone(lock().entry(key).or_insert(found))
}

pub(crate) fn is_script(path: &str) -> bool {
    stem_of(path).len() < path.len() || has_script_parts(path)
}

/// Without `.ts`, `.d.ts`, `.mjsx`, `.py` and so on.
pub(crate) fn stem_of(path: &str) -> &str {
    let Some((stem, ending)) = path.rsplit_once('.') else {
        return path;
    };
    let plain = ending.strip_prefix(['c', 'm']).unwrap_or(ending);
    if matches!(plain, "js" | "ts" | "jsx" | "tsx") {
        stem.strip_suffix(".d").unwrap_or(stem)
    } else if ending == "py" {
        stem
    } else {
        path
    }
}

/// `a` of `src/a.ts`
pub(crate) fn name_of_stem(path: &str) -> &str {
    name_of(stem_of(path))
}

/// A name at the end of a sentence has a dot behind it.
pub(crate) fn without_punctuation(name: &str) -> &str {
    if name.contains('[') { name.trim_end_matches('.') } else { name.trim_end_matches(['.', ']']) }
}
