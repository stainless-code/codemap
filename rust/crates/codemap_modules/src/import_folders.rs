//! In which folders a new file could change where an import leads. The index
//! remembers how they looked, so that an update sees what isn't indexed itself:
//! a stylesheet of Sass, the output of a build, an ignored file.

use std::path::Path;
use std::rc::Rc;

use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::deno::Mapped;
use crate::disk_state::{CHANGED_SINCE_READ, hash, state_before, state_of};
use crate::framework_names;
use crate::json;
use crate::memo::Memo;
use crate::paths::{existing_real_path, folder_of, join, relative, resolve, text};
use crate::resolver::Resolver;
use crate::specifier::{
    Importer, is_css_file, is_in_node_modules, is_package, package_name, without_query,
};
use crate::tsconfig::Mapping;

const IMPORTS: &str = "
    SELECT i.file_path, i.source, i.resolved_path
    FROM json_each(?) f CROSS JOIN imports i ON i.file_path = f.value
    ORDER BY f.key, i.id";
const DYNAMIC_IMPORTS: &str = "
    SELECT d.file_path, d.source_text, d.resolved_path
    FROM json_each(?) f CROSS JOIN dynamic_imports d ON d.file_path = f.value
    WHERE d.source_kind = 'literal' AND d.source_text <> ''
    ORDER BY f.key, d.line_start, d.id";
const RE_EXPORTS: &str = "
    SELECT e.file_path, e.re_export_source, e.re_export_resolved_path
    FROM json_each(?) f CROSS JOIN exports e ON e.file_path = f.value
    WHERE e.is_re_export = 1 AND e.re_export_source <> ''
    ORDER BY f.key, e.id";

const KEY: &str = "import_folders";

/// The value of `import_folders` in `meta`, and what has changed since.
#[derive(Debug, Default)]
pub struct ImportFolders {
    known: IndexMap<String, Folder>,
    /// Folders that look different, with the new state. Without one, the folder
    /// is gone.
    looks_different: Vec<(String, Option<String>)>,
    changed: FxHashSet<String>,
}

#[derive(Debug)]
struct Folder {
    state: String,
    /// The hash of the names that aren't in the index.
    other_names: String,
}

impl ImportFolders {
    /// Compares only times, which is quick.
    pub fn look(db: &Connection, root: &Path, now: i64) -> rusqlite::Result<Self> {
        let stored = codemap_db::meta(db, KEY)?.unwrap_or_default();
        let stored: Vec<[String; 3]> = serde_json::from_str(&stored).unwrap_or_default();
        let known: IndexMap<_, _> = stored
            .into_iter()
            .map(|[folder, state, other_names]| (folder, Folder { state, other_names }))
            .collect();
        let looks_different = known
            .iter()
            .filter(|(folder, known)| state_of(&root.join(folder)).as_ref() != Some(&known.state))
            .map(|(folder, _)| {
                let path = root.join(folder);
                let state =
                    codemap_disk::exists(&path).then(|| or_changed(state_before(&path, now)));
                (folder.clone(), state)
            })
            .collect();
        Ok(Self { known, looks_different, changed: FxHashSet::default() })
    }

    /// Reads the names in the folders that look different. Only one that isn't
    /// in the index can change where an import leads without being noticed.
    pub fn compare(&mut self, root: &Path, is_indexed: &dyn Fn(&str) -> bool) {
        for (folder, state) in &self.looks_different {
            let Some(state) = state else {
                self.known.shift_remove(folder);
                self.changed.insert(folder.clone());
                continue;
            };
            let other_names = or_changed(other_names(&root.join(folder), folder, is_indexed));
            let known = self.known.get(folder);
            if known.is_none_or(|known| known.other_names != other_names) {
                self.changed.insert(folder.clone());
            }
            self.known.insert(folder.clone(), Folder { state: state.clone(), other_names });
        }
    }

    pub fn have_changed(&self) -> bool {
        !self.changed.is_empty()
    }

    /// Whether the index has to store other times, at least.
    pub(crate) fn are_stale(&self) -> bool {
        !self.looks_different.is_empty()
    }

    /// The folders that decide where an import leads and that look different now,
    /// or that are new.
    pub(crate) fn is_changed(&self, folder: &str) -> bool {
        self.changed.contains(folder) || !self.known.contains_key(folder)
    }

    /// The folders that the imports of `files` depend on are added. `removed`
    /// files are no longer among the names that the index knows. `read_at` is
    /// when the run began to list the files, in milliseconds since 1970.
    pub(crate) fn follow(
        &mut self,
        db: &Connection,
        resolver: &Resolver,
        files: &[String],
        removed: &[String],
        read_at: i64,
    ) -> rusqlite::Result<()> {
        let indexed = db
            .prepare("SELECT path FROM files")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<FxHashSet<String>>>()?;
        let is_indexed = |path: &str| indexed.contains(path);
        let look = |folder: &str| {
            let path = resolver.root().join(folder);
            let state = state_before(&path, read_at);
            let names = state.as_ref().and_then(|_| other_names(&path, folder, &is_indexed));
            Folder { state: or_changed(state), other_names: or_changed(names) }
        };
        for path in removed {
            if let Some(known) = self.known.get_mut(folder_of(path)) {
                *known = look(folder_of(path));
            }
        }
        let finder = Finder::new(resolver);
        let mut folders = IndexSet::new();
        let files = serde_json::Value::from(files).to_string();
        for sql in [IMPORTS, DYNAMIC_IMPORTS, RE_EXPORTS] {
            let mut statement = db.prepare(sql)?;
            let mut rows = statement.query([&files])?;
            while let Some(row) = rows.next()? {
                let (file, source): (String, String) = (row.get(0)?, row.get(1)?);
                let target: Option<String> = row.get(2)?;
                let is_indexed = target.as_deref().is_some_and(is_indexed);
                finder.add_folders_of(&file, &source, target.as_deref(), is_indexed, &mut folders);
            }
        }
        for folder in folders {
            if !self.known.contains_key(&folder) {
                let looked = look(&folder);
                self.known.insert(folder, looked);
            }
        }
        Ok(())
    }

    pub(crate) fn store(&self, db: &Connection) -> rusqlite::Result<()> {
        let folders = self.known.iter().map(|(folder, Folder { state, other_names })| {
            serde_json::json!([folder, state, other_names])
        });
        codemap_db::set_meta(db, KEY, &serde_json::Value::from_iter(folders).to_string())
    }
}

fn or_changed(text: Option<String>) -> String {
    text.unwrap_or_else(|| CHANGED_SINCE_READ.to_owned())
}

/// All names that aren't in the index, as one hash.
fn other_names(path: &Path, folder: &str, is_indexed: &dyn Fn(&str) -> bool) -> Option<String> {
    let mut names = Vec::new();
    for entry in codemap_disk::read_dir(path).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let below = if folder == "." { name.clone() } else { format!("{folder}/{name}") };
        if is_of_editor_or_system(&name) || is_indexed(&below) {
            continue;
        }
        let kind = entry.file_type().ok()?;
        names.push(if kind.is_dir() {
            format!("{name}/")
        } else if kind.is_symlink() {
            format!("{name}>{}", codemap_disk::read_link(&entry.path()).ok()?.to_string_lossy())
        } else {
            name
        });
    }
    names.sort_by(|a, b| json::compare(a, b));
    names.insert(0, text(&existing_real_path(path)?));
    Some(hash(&names.join("\n")))
}

/// Or of Python, which writes such a folder when it runs.
fn is_of_editor_or_system(name: &str) -> bool {
    let is_swap_file = matches!(name.as_bytes(), [.., b'.', b's', b'w', b'a'..=b'p']);
    matches!(name, ".DS_Store" | "__pycache__")
        || name.starts_with(".#")
        || name.ends_with(['~', '#'])
        || is_swap_file
}

pub(crate) struct Finder<'a> {
    resolver: &'a Resolver,
    folders_at: Memo<String, Vec<String>>,
    nearest: Memo<String, String>,
    /// By file.
    mappings: Memo<String, Rc<[Rc<Mapping>]>>,
}

impl<'a> Finder<'a> {
    pub(crate) fn new(resolver: &'a Resolver) -> Self {
        Self {
            resolver,
            folders_at: Memo::default(),
            nearest: Memo::default(),
            mappings: Memo::default(),
        }
    }

    pub(crate) fn add_folders_of(
        &self,
        file: &str,
        source: &str,
        target: Option<&str>,
        is_indexed: bool,
        folders: &mut IndexSet<String>,
    ) {
        let importer = Importer::of(file);
        if let Some(modules) = self.resolver.language_of(file) {
            if !is_indexed {
                let looked_in = modules.folders_of(file, source);
                // One that isn't there would look changed with each question.
                let there = looked_in.iter().map(|folder| self.nearest_folder(&join(".", folder)));
                folders.extend(there);
            }
            return;
        }
        let (places, mut sources) = self.places_of(file, importer, without_query(source));
        // Nothing goes before it.
        let is_settled = |place: &str| {
            is_indexed
                && target.is_some_and(|target| importer.takes_first(place, target))
                && !self.resolver.has_module_suffixes(file)
        };
        // `#name` leads to the file that its line names, or to the source behind it.
        if source.starts_with('#') && places.iter().any(|place| is_settled(place)) {
            sources.clear();
        }
        // A source of a package only counts if there is no second one.
        let open = places.into_iter().filter(|place| !is_settled(place)).chain(sources);
        for place in open {
            folders.extend(self.folders_at.get(&place, || self.find_folders_at(&place)));
        }
        if let Some(target) = target.filter(|target| !is_indexed && !is_in_node_modules(target)) {
            // For the same reason.
            folders.insert(self.nearest_folder(folder_of(target)));
        }
    }

    /// Where the resolver looks, without the endings, and where the sources of an
    /// own package can be.
    fn places_of(
        &self,
        file: &str,
        importer: Importer,
        source: &str,
    ) -> (Vec<String>, Vec<String>) {
        let folder = folder_of(file);
        if importer == Importer::Stylesheet {
            let is_file = is_css_file(source);
            return (is_file.then(|| join(folder, source)).into_iter().collect(), Vec::new());
        }
        if source.starts_with('.') {
            return (vec![join(folder, source)], Vec::new());
        }
        if Path::new(source).has_root() {
            return (vec![self.relative(Path::new(source))], Vec::new());
        }
        let mapped_to = self.resolver.packages().mapped(file, source);
        let source = match &mapped_to {
            Some(Mapped::Place(place)) => return (vec![place.clone()], Vec::new()),
            Some(Mapped::Package(name)) => name,
            Some(Mapped::Elsewhere) | None => source,
        };
        let mappings = self.mappings_for(file);
        let mapped = mappings.iter().flat_map(|mapping| mapping.targets(source));
        let mut places: Vec<String> =
            mapped.map(|target| self.relative(Path::new(&target))).collect();
        places.extend(framework_names::places_of(self.resolver.packages(), file, source));
        let mut sources = Vec::new();
        if source.starts_with('#') {
            let packages = self.resolver.packages();
            places.extend(packages.private_import_places(folder, source));
            if let Some(package) = packages.own_package_json(folder) {
                sources = self.resolver.sources().places_of(&package, source);
            }
        } else if is_package(source)
            && let Some(package) = self.resolver.packages().package_of_import(file, source)
        {
            let subpath = format!(".{}", &source[package_name(source).len()..]);
            sources = self.resolver.sources().places_of(&package, &subpath);
        }
        (places, sources)
    }

    fn mappings_for(&self, file: &str) -> Rc<[Rc<Mapping>]> {
        self.mappings.get(file, || {
            let path = self.resolver.root().join(file);
            self.resolver.tsconfigs().all_mappings_for(&path).into()
        })
    }

    /// The folder in which the place is, and what a folder itself names.
    fn find_folders_at(&self, place: &str) -> Vec<String> {
        let mut folders = vec![self.nearest_folder(folder_of(place))];
        if self.is_folder(place) {
            folders.push(place.to_owned());
            if let Some(package) = self.resolver.packages().named_package_in(place) {
                let inside = self.resolver.sources().places_of(&package, ".");
                folders.extend(inside.iter().map(|place| self.nearest_folder(folder_of(place))));
            }
        }
        folders
    }

    /// The folder itself, or the next one above that is there.
    fn nearest_folder(&self, path: &str) -> String {
        self.nearest.get(path, || {
            let absolute = resolve(self.resolver.root(), path);
            match absolute.parent().map(|above| self.relative(above)) {
                Some(above) if above != path && !codemap_disk::is_dir(&absolute) => {
                    self.nearest_folder(&above)
                }
                _ => path.to_owned(),
            }
        })
    }

    fn is_folder(&self, path: &str) -> bool {
        codemap_disk::is_dir(&resolve(self.resolver.root(), path))
    }

    fn relative(&self, path: &Path) -> String {
        relative(self.resolver.root(), &resolve(path, ""))
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn only_names_that_are_not_indexed_count() {
        let folder = format!("codemap-other-names-{}", std::process::id());
        let path = std::env::temp_dir().join(folder);
        fs::create_dir_all(path.join("sub")).unwrap();
        for name in ["b.scss", "a.ts", "B.txt", ".DS_Store", ".#a", "a~", "#a#", ".a.swp", "a.swz"]
        {
            fs::write(path.join(name), "").unwrap();
        }
        let real = text(&existing_real_path(&path).unwrap());
        let is_indexed = |path: &str| path == "src/a.ts";
        let names = other_names(&path, "src", &is_indexed);
        fs::remove_dir_all(&path).unwrap();
        assert_eq!(names, Some(hash(&format!("{real}\nB.txt\na.swz\nb.scss\nsub/"))));
        assert_eq!(other_names(&path, "src", &is_indexed), None);
    }
}
