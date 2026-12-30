//! In which folders a new file could change where an import leads. The index
//! remembers how they looked, so that an update sees what isn't indexed itself:
//! a stylesheet of Sass, the output of a build, an ignored file.

use std::path::Path;

use indexmap::IndexSet;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::disk_state::{CHANGED_SINCE_READ, hash, state_before};
use crate::json;
use crate::memo::Memo;
use crate::paths::{existing_real_path, folder_of, join, relative, resolve, text};
use crate::resolver::Resolver;
use crate::specifier::{
    Importer, is_css_file, is_in_node_modules, is_package, package_name, without_query,
};

const IMPORTS: &str = "
    SELECT i.file_path, i.source, i.resolved_path
    FROM files f CROSS JOIN imports i ON i.file_path = f.path
    ORDER BY f.rowid, i.id";
const DYNAMIC_IMPORTS: &str = "
    SELECT d.file_path, d.source_text, d.resolved_path
    FROM files f CROSS JOIN dynamic_imports d ON d.file_path = f.path
    WHERE d.source_kind = 'literal' AND d.source_text <> ''
    ORDER BY f.rowid, d.line_start, d.id";
const RE_EXPORTS: &str = "
    SELECT e.file_path, e.re_export_source, e.re_export_resolved_path
    FROM files f CROSS JOIN exports e ON e.file_path = f.path
    WHERE e.is_re_export = 1 AND e.re_export_source <> ''
    ORDER BY f.rowid, e.id";

/// The value of `import_folders` in `meta`. `read_at` is when the run began to
/// list the files, in milliseconds since 1970.
pub(crate) fn import_folders(
    db: &Connection,
    resolver: &Resolver,
    read_at: i64,
) -> rusqlite::Result<String> {
    let indexed = db
        .prepare("SELECT path FROM files")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<FxHashSet<String>>>()?;
    let finder = Finder { resolver, folders_at: Memo::default(), nearest: Memo::default() };
    let mut folders: IndexSet<String> = IndexSet::new();
    for sql in [IMPORTS, DYNAMIC_IMPORTS, RE_EXPORTS] {
        let mut statement = db.prepare(sql)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let (file, source): (String, String) = (row.get(0)?, row.get(1)?);
            let target: Option<String> = row.get(2)?;
            let is_indexed = target.as_ref().is_some_and(|target| indexed.contains(target));
            finder.add_folders_of(&file, &source, target.as_deref(), is_indexed, &mut folders);
        }
    }
    let states = folders.iter().map(|folder| {
        let path = resolver.root().join(folder);
        let state = state_before(&path, read_at);
        let names = state.as_ref().and_then(|_| other_names(&path, folder, &indexed));
        let or_changed =
            |text: Option<String>| text.unwrap_or_else(|| CHANGED_SINCE_READ.to_owned());
        serde_json::json!([folder, or_changed(state), or_changed(names)])
    });
    Ok(serde_json::Value::from_iter(states).to_string())
}

/// All names that aren't in the index, as one hash.
fn other_names(path: &Path, folder: &str, indexed: &FxHashSet<String>) -> Option<String> {
    let mut names = Vec::new();
    for entry in path.read_dir().ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let below = if folder == "." { name.clone() } else { format!("{folder}/{name}") };
        if is_of_editor_or_system(&name) || indexed.contains(&below) {
            continue;
        }
        let kind = entry.file_type().ok()?;
        names.push(if kind.is_dir() {
            format!("{name}/")
        } else if kind.is_symlink() {
            format!("{name}>{}", entry.path().read_link().ok()?.to_string_lossy())
        } else {
            name
        });
    }
    names.sort_by(|a, b| json::compare(a, b));
    names.insert(0, text(&existing_real_path(path)?));
    Some(hash(&names.join("\n")))
}

fn is_of_editor_or_system(name: &str) -> bool {
    let is_swap_file = matches!(name.as_bytes(), [.., b'.', b's', b'w', b'a'..=b'p']);
    name == ".DS_Store" || name.starts_with(".#") || name.ends_with(['~', '#']) || is_swap_file
}

struct Finder<'a> {
    resolver: &'a Resolver,
    folders_at: Memo<String, Vec<String>>,
    nearest: Memo<String, String>,
}

impl Finder<'_> {
    fn add_folders_of(
        &self,
        file: &str,
        source: &str,
        target: Option<&str>,
        is_indexed: bool,
        folders: &mut IndexSet<String>,
    ) {
        let importer = Importer::of(file);
        for place in self.places_of(file, importer, without_query(source)) {
            // Nothing goes before it.
            if is_indexed && target.is_some_and(|target| importer.takes_first(&place, target)) {
                continue;
            }
            folders.extend(self.folders_at.get(&place, || self.find_folders_at(&place)));
        }
        if let Some(target) = target.filter(|target| !is_indexed && !is_in_node_modules(target)) {
            folders.insert(folder_of(target).to_owned());
        }
    }

    /// Where the resolver looks, without the endings.
    fn places_of(&self, file: &str, importer: Importer, source: &str) -> Vec<String> {
        let folder = folder_of(file);
        if importer == Importer::Stylesheet {
            return if is_css_file(source) { vec![join(folder, source)] } else { Vec::new() };
        }
        if source.starts_with('.') {
            return vec![join(folder, source)];
        }
        if Path::new(source).is_absolute() {
            return vec![self.relative(Path::new(source))];
        }
        let path = self.resolver.root().join(file);
        let mappings = self.resolver.tsconfigs().all_mappings_for(&path);
        let mapped = mappings.iter().flat_map(|mapping| mapping.targets(source));
        let mut places: Vec<String> =
            mapped.map(|target| self.relative(Path::new(&target))).collect();
        if source.starts_with('#') {
            places.extend(self.resolver.packages().private_import_places(folder, source));
        } else if is_package(source)
            && let Some(package) = self.resolver.packages().package_of_import(file, source)
        {
            let subpath = format!(".{}", &source[package_name(source).len()..]);
            places.extend(self.resolver.sources().places_of(&package, &subpath));
        }
        places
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
                Some(above) if above != path && !absolute.is_dir() => self.nearest_folder(&above),
                _ => path.to_owned(),
            }
        })
    }

    fn is_folder(&self, path: &str) -> bool {
        resolve(self.resolver.root(), path).is_dir()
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
        let indexed = FxHashSet::from_iter(["src/a.ts".to_owned()]);
        let real = text(&existing_real_path(&path).unwrap());
        let names = other_names(&path, "src", &indexed);
        fs::remove_dir_all(&path).unwrap();
        assert_eq!(names, Some(hash(&format!("{real}\nB.txt\na.swz\nb.scss\nsub/"))));
        assert_eq!(other_names(&path, "src", &indexed), None);
    }
}
