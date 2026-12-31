//! Which file declares a type of Java.
//!
//! The files say it themselves: `package a.b;` and the types in them. So nobody reads a
//! file of Gradle or Maven, and a type needs no file of its own name. What the project
//! doesn't declare belongs to a library, or to code that a build generates.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{PoisonError, RwLock};

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::language::{Earlier, JAVA, Language, LanguageModules, Target};

/// The types of a project in Java. It knows them once somebody has read the files.
#[derive(Default)]
pub struct JavaModules {
    types: RwLock<JavaTypes>,
    /// Set if types have come, gone or moved, so that a file nobody has read again can use
    /// another one.
    have_moved: AtomicBool,
}

#[derive(Debug, Default)]
pub(crate) struct JavaTypes {
    /// The files that declare `a.b.Map.Entry`, in the order of their paths. Most often one,
    /// but two modules can have the same name.
    declared: FxHashMap<String, Vec<String>>,
    /// The package of each file.
    packages: FxHashMap<String, String>,
    names_of_packages: FxHashSet<String>,
}

const FILES: &str = "
    SELECT f.path, coalesce(s.owner_symbol_name, '')
    FROM files f LEFT JOIN scopes s ON s.file_path = f.path AND s.local_id = 0
    WHERE f.language = 'java' ORDER BY f.path";

/// Outer types come before those in them.
///
/// The first index has none of its lookup indexes yet when it asks this and what follows, so
/// SQLite chooses where to start: a `CROSS JOIN` reads whole tables for each file.
const TYPES: &str = "
    SELECT s.file_path, s.name, s.scope_local_id, s.class_scope_id
    FROM files f JOIN symbols s ON s.file_path = f.path
    WHERE f.language = 'java' AND s.kind IN ('class', 'interface', 'enum', 'record')
    ORDER BY s.file_path, s.id";

/// Names that can mean a type.
const USED: &str = "
    SELECT f.path, r.name
    FROM files f
    JOIN file_numbers n ON n.path = f.path
    JOIN main.\"references\" r ON r.file = n.id
    WHERE f.language = 'java' AND r.kind IN ('type', 'value')";

const IMPORTED: &str = "
    SELECT f.path, i.local_name, i.source
    FROM files f JOIN import_specifiers i ON i.file_path = f.path
    WHERE f.language = 'java'";

const CHOSEN: &str = " AND f.path IN (SELECT value FROM json_each(?1))";

/// What the imports of a file say about names without one.
#[derive(Default)]
struct Imported {
    names: FxHashSet<String>,
    /// `a.b` of `import a.b.*`
    open: Vec<String>,
}

impl JavaTypes {
    pub(crate) fn read(db: &Connection) -> rusqlite::Result<Self> {
        let mut types = Self::default();
        let mut files = db.prepare_cached(FILES)?;
        let mut rows = files.query([])?;
        while let Some(row) = rows.next()? {
            let (file, package): (String, String) = (row.get(0)?, row.get(1)?);
            types.names_of_packages.insert(package.clone());
            types.packages.insert(file, package);
        }
        let mut declared = db.prepare_cached(TYPES)?;
        let mut rows = declared.query([])?;
        // The full names of the types in one file, by the scopes of their bodies.
        let mut file = String::new();
        let mut around: FxHashMap<u32, String> = FxHashMap::default();
        while let Some(row) = rows.next()? {
            let path = row.get_ref(0)?.as_str()?;
            if path != file {
                path.clone_into(&mut file);
                around.clear();
                let package = types.packages.get(path).cloned().unwrap_or_default();
                around.insert(0, package);
            }
            // Nobody outside of a function sees a type in it.
            let Some(outer) = around.get(&row.get(2)?) else { continue };
            let full = join(outer, row.get_ref(1)?.as_str()?);
            if let Some(body) = row.get(3)? {
                around.insert(body, full.clone());
            }
            types.declared.entry(full).or_default().push(file.clone());
        }
        Ok(types)
    }

    /// The file that declares a type, seen from another one: of two modules with the same
    /// name, the nearest one is meant.
    pub(crate) fn file_of(&self, from: &str, full: &str) -> Option<&str> {
        let files = self.declared.get(full)?;
        let nearest = codemap_text::nearest_in_java(from, files.iter().map(String::as_str))?;
        files.get(nearest).map(String::as_str)
    }

    pub(crate) fn package_of(&self, file: &str) -> Option<&str> {
        self.packages.get(file).map(String::as_str)
    }

    fn find(&self, from: &str, name: &str) -> Target {
        if name.starts_with("java.") || name.starts_with("javax.") {
            return Target::StandardLibrary;
        }
        let mut path = name.strip_suffix(".*").unwrap_or(name);
        if path != name && self.names_of_packages.contains(path) {
            return Target::Folder;
        }
        // `a.b.C.D` is a type in `C`, and `a.b.C.create` a method that `C` has.
        loop {
            if let Some(file) = self.file_of(from, path) {
                return Target::File(file.to_owned());
            }
            match path.rsplit_once('.') {
                Some((outer, _)) if self.names_of_packages.contains(outer) => {
                    return Target::Missing;
                }
                Some((outer, _)) => path = outer,
                None => return Target::Package,
            }
        }
    }

    /// Everything that decides which file a name leads to, as a text to compare.
    fn as_text(&self) -> String {
        let mut lines: Vec<String> =
            self.declared.iter().map(|(name, files)| format!("{name} {files:?}")).collect();
        lines.extend(self.packages.iter().map(|(file, package)| format!("{file} {package}")));
        lines.sort_unstable();
        codemap_text::hash(&lines.join("\n"))
    }
}

impl JavaModules {
    fn types(&self) -> std::sync::RwLockReadGuard<'_, JavaTypes> {
        self.types.read().unwrap_or_else(PoisonError::into_inner)
    }
}

impl LanguageModules for JavaModules {
    fn language(&self) -> &'static Language {
        &JAVA
    }

    fn find(&self, file: &str, module: &str) -> Target {
        self.types().find(file, module)
    }

    fn could_be_in(&self, _: &str, module: &str, path: &str) -> bool {
        let Some(path) = path.strip_suffix(".java") else { return false };
        let module = module.strip_suffix(".*").unwrap_or(module).replace('.', "/");
        let mut ends = module.match_indices('/').map(|(at, _)| &module[..at]).chain([&*module]);
        ends.any(|end| {
            path.strip_suffix(end).is_some_and(|top| top.is_empty() || top.ends_with('/'))
        })
    }

    /// Which types there are says [`Self::learn`], wherever they are.
    fn folders_of(&self, _: &str, _: &str) -> Vec<String> {
        Vec::new()
    }

    fn learn(&self, db: &Connection) -> rusqlite::Result<String> {
        let types = JavaTypes::read(db)?;
        let text = types.as_text();
        *self.types.write().unwrap_or_else(PoisonError::into_inner) = types;
        Ok(text)
    }

    fn before(&self, _: &Earlier) -> Option<Box<dyn LanguageModules>> {
        self.have_moved.store(true, Ordering::Relaxed);
        None
    }

    /// Types of the same package need no import, and `import a.b.*` doesn't say which ones
    /// it takes.
    fn write_edges(&self, db: &Connection, files: Option<&[String]>) -> rusqlite::Result<()> {
        let is_all = files.is_none() || self.have_moved.swap(false, Ordering::Relaxed);
        let files =
            files.filter(|_| !is_all).map(|files| serde_json::Value::from(files).to_string());
        db.execute(
            "DELETE FROM dependencies
             WHERE kind = 'package'
               AND from_path IN (SELECT path FROM files WHERE language = 'java')
               AND (?1 IS NULL OR from_path IN (SELECT value FROM json_each(?1)))",
            [&files],
        )?;
        // An import of a type in the own file leads to no other one.
        db.execute(
            "DELETE FROM dependencies WHERE from_path = to_path
               AND from_path IN (SELECT path FROM files WHERE language = 'java')",
            [],
        )?;
        let chosen = if files.is_some() { CHOSEN } else { "" };
        let params = rusqlite::params_from_iter(files.iter());
        let mut imported: FxHashMap<String, Imported> = FxHashMap::default();
        let mut imports = db.prepare(&format!("{IMPORTED}{chosen} ORDER BY i.id"))?;
        let mut rows = imports.query(params.clone())?;
        while let Some(row) = rows.next()? {
            let of_file = imported.entry(row.get(0)?).or_default();
            let source = row.get_ref(2)?.as_str()?;
            match source.strip_suffix(".*") {
                Some(open) => of_file.open.push(open.to_owned()),
                None => _ = of_file.names.insert(row.get(1)?),
            }
        }
        let types = self.types();
        let mut insert = db.prepare_cached(
            "INSERT OR IGNORE INTO dependencies (from_path, to_path, kind) VALUES (?, ?, 'package')",
        )?;
        let mut seen: FxHashSet<(String, String)> = FxHashSet::default();
        let mut used = db.prepare(&format!("{USED}{chosen}"))?;
        let mut rows = used.query(params)?;
        while let Some(row) = rows.next()? {
            let (file, name): (String, String) = (row.get(0)?, row.get(1)?);
            let of_file = imported.get(&file);
            if of_file.is_some_and(|imported| imported.names.contains(&name)) {
                continue;
            }
            let pair = (file, name);
            if seen.contains(&pair) {
                continue;
            }
            let (file, name) = (&*pair.0, &*pair.1);
            let package = types.package_of(file).unwrap_or_default();
            let own = types.file_of(file, &join(package, name));
            let found = own.or_else(|| {
                let open = &of_file?.open;
                open.iter().find_map(|from| types.file_of(file, &join(from, name)))
            });
            // With its package in front, or a name that only its own file has.
            let found = found.or_else(|| types.file_of(file, name));
            if let Some(found) = found.filter(|found| *found != file) {
                insert.execute([file, found])?;
            }
            seen.insert(pair);
        }
        drop(types);
        Ok(())
    }
}

fn join(outer: &str, name: &str) -> String {
    if outer.is_empty() { name.to_owned() } else { format!("{outer}.{name}") }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn types(files: &[(&str, &str, &[&str])]) -> JavaTypes {
        let mut types = JavaTypes::default();
        for (file, package, names) in files {
            types.packages.insert((*file).to_owned(), (*package).to_owned());
            types.names_of_packages.insert((*package).to_owned());
            for name in *names {
                let files = types.declared.entry(join(package, name)).or_default();
                files.push((*file).to_owned());
            }
        }
        types
    }

    #[test]
    fn an_import_leads_to_the_file_that_declares_the_type() {
        let types = types(&[
            ("app/src/main/java/a/b/Map.java", "a.b", &["Map", "Map.Entry", "Second"]),
            ("odd/place.java", "a.c", &["Other"]),
        ]);
        let map = Target::File("app/src/main/java/a/b/Map.java".to_owned());
        for (name, expected) in [
            ("a.b.Map", map.clone()),
            ("a.b.Map.Entry", map.clone()),
            // A method of `Map`, and all that it has.
            ("a.b.Map.of", map.clone()),
            ("a.b.Map.*", map.clone()),
            ("a.b.Second", map),
            ("a.c.Other", Target::File("odd/place.java".to_owned())),
            ("a.b.*", Target::Folder),
            // Generated, or gone.
            ("a.b.Gone", Target::Missing),
            ("java.util.List", Target::StandardLibrary),
            ("org.lib.Map", Target::Package),
            ("a.d.*", Target::Package),
        ] {
            assert_eq!(types.find("app/src/main/java/a/Use.java", name), expected, "{name}");
        }
    }
}
