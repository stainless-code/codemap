//! Which file a name in a text means.

use std::sync::Mutex;

use codemap_glob::Globs;
use codemap_js::has_script_parts;
use codemap_modules::paths::{folder_of, join, name_of, normalize};
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::Mention;

type Lists = FxHashMap<String, Vec<String>>;

/// The files that nobody imports, and all others with the same name, because a
/// text can mean those.
pub(crate) struct Names {
    unlinked: FxHashSet<String>,
    /// In the order of the index, for the patterns.
    in_order: Vec<String>,
    /// The names that are looked for, without an ending.
    sought: FxHashSet<String>,
    by_stem: Lists,
    /// The path and `/` with its stem.
    by_name: FxHashMap<String, Vec<(String, String)>>,
    packages: FxHashSet<String>,
    /// What each file imports, if that leads somewhere.
    imports: FxHashMap<String, FxHashSet<String>>,
    /// Many files ask for the same pattern.
    by_glob: Mutex<Lists>,
}

pub(crate) type IsNamed<'a> = Box<dyn Fn(&str) -> bool + 'a>;

/// Patterns for one use. The first place with a file counts.
pub(crate) struct Fitting<'a> {
    pub(crate) places: Vec<Vec<String>>,
    pub(crate) is_named: Option<IsNamed<'a>>,
}

impl Names {
    pub(crate) fn read(db: &Connection, unlinked: Vec<String>) -> rusqlite::Result<Self> {
        let mut names = Self {
            sought: unlinked.iter().map(|path| name_of(stem_of(path)).to_owned()).collect(),
            unlinked: unlinked.iter().cloned().collect(),
            in_order: unlinked,
            by_stem: Lists::default(),
            by_name: FxHashMap::default(),
            packages: FxHashSet::default(),
            imports: FxHashMap::default(),
            by_glob: Mutex::default(),
        };
        if names.is_empty() {
            return Ok(names);
        }
        let mut files = db.prepare("SELECT path FROM files")?;
        for path in files.query_map([], |row| row.get::<_, String>(0))? {
            names.add(path?);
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
        if name_of(&path) == "package.json" {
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

    /// The folder of the nearest `package.json`.
    pub(crate) fn package_of<'a>(&self, path: &'a str) -> &'a str {
        let mut folder = folder_of(path);
        while folder != "." && !self.packages.contains(folder) {
            folder = folder_of(folder);
        }
        folder
    }

    /// The files that `name` means in `named_in`. Nothing for an import, which
    /// the index follows.
    pub(crate) fn files_named(&self, name: &str, named_in: &str) -> Vec<String> {
        let mut found = self.resolve(name, named_in);
        found.retain(|path| self.unlinked.contains(path) && path != named_in);
        let is_import = self.imports.get(named_in).is_some_and(|sources| sources.contains(name));
        if is_import { Vec::new() } else { found }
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
        found.to_vec()
    }

    fn files_ending_with(&self, path: &str) -> Vec<String> {
        let end = format!("/{}", stem_of(path));
        let named = self.by_name.get(name_of(stem_of(path))).map_or(&[][..], Vec::as_slice);
        named
            .iter()
            .filter(|(_, stem)| stem.ends_with(&end))
            .map(|(path, _)| path.clone())
            .collect()
    }

    pub(crate) fn files_fitting(&self, fitting: &Fitting) -> Vec<String> {
        for globs in &fitting.places {
            let mut found = self.by_glob(globs);
            if !found.is_empty() {
                if let Some(is_named) = &fitting.is_named {
                    found.retain(|path| is_named(path));
                }
                return found;
            }
        }
        Vec::new()
    }

    fn by_glob(&self, globs: &[String]) -> Vec<String> {
        let key = globs.join("\n");
        let known = || self.by_glob.lock().expect("nobody panics with it");
        if let Some(found) = known().get(&key) {
            return found.clone();
        }
        // Reading a pattern takes longer than a look at how it starts.
        let start = globs.first().map_or("", |glob| {
            &glob[..glob.find(['\\', '*', '?', '{', '[', '(']).unwrap_or(glob.len())]
        });
        let mut found = Vec::new();
        if self.in_order.iter().any(|path| path.starts_with(start)) {
            let globs = Globs::new(globs, &[]);
            found.extend(self.in_order.iter().filter(|path| globs.takes(path)).cloned());
        }
        known().insert(key, found.clone());
        found
    }

    /// The files that `node word` or a pattern on a command line means.
    pub(crate) fn files_run_by(&self, word: &str, named_in: &str) -> Vec<String> {
        if word.contains(['*', '{']) {
            let start = word.find(['*', '{']).map_or(word, |at| &word[..at]);
            let is_plain =
                |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '-');
            // At least one folder in front of it.
            let has_folder = start.match_indices('/').any(|(slash, _)| {
                start[..slash].ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
            });
            if !start.chars().all(is_plain) || !has_folder {
                return Vec::new();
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
    pub(crate) fn files_between(&self, start: &str, end: &str, named_in: &str) -> Vec<String> {
        let end = stem_of(end);
        for folder in [folder_of(named_in), self.package_of(named_in), "."] {
            let start = join(folder, start);
            let fits = |path: &&String| {
                let rest = path.strip_prefix(&*start).map(|_| &stem_of(path)[start.len()..]);
                let variable = rest.and_then(|rest| rest.strip_suffix(end));
                variable.is_some_and(|variable| !variable.is_empty() && !variable.contains('/'))
            };
            let is_long_enough = |path: &&String| stem_of(path).len() >= start.len();
            let found: Vec<String> =
                self.in_order.iter().filter(is_long_enough).filter(fits).cloned().collect();
            if !found.is_empty() {
                return found;
            }
        }
        Vec::new()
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
            mentions.extend(files.into_iter().map(|path| Mention {
                path,
                named_in: named_in.clone(),
                line,
                is_note: false,
            }));
        }
        Ok(mentions)
    }
}

pub(crate) fn is_script(path: &str) -> bool {
    stem_of(path).len() < path.len() || has_script_parts(path)
}

/// Without `.ts`, `.d.ts`, `.mjsx` and so on.
pub(crate) fn stem_of(path: &str) -> &str {
    let Some((stem, ending)) = path.rsplit_once('.') else {
        return path;
    };
    let plain = ending.strip_prefix(['c', 'm']).unwrap_or(ending);
    if matches!(plain, "js" | "ts" | "jsx" | "tsx") {
        stem.strip_suffix(".d").unwrap_or(stem)
    } else {
        path
    }
}

/// A name at the end of a sentence has a dot behind it.
pub(crate) fn without_punctuation(name: &str) -> &str {
    if name.contains('[') { name.trim_end_matches('.') } else { name.trim_end_matches(['.', ']']) }
}
