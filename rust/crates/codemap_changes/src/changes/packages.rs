//! Packages that a `package.json` or a `deno.json` gained or lost, and who imports them.

use codemap_commits::ChangedFile;
use codemap_db::rusqlite::{self, Connection};
use codemap_impact::Place;
use codemap_modules::{imported_name, is_manifest};
use codemap_project::paths::is_below;
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::compare::Side;
use super::unread::{Sought, Unread};
use super::{Problem, builtin};
use crate::sql::{list, rows};

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct PackageFileChange {
    pub file_path: String,
    /// Such as `dependencies`. Empty if it isn't there.
    pub kinds_before: Vec<String>,
    pub kinds_now: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct MentionPlace {
    pub file_path: String,
    pub line_start: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct ChangedPackage {
    pub name: String,
    pub package_files: Vec<PackageFileChange>,
    /// How many others declare it too.
    pub other_package_files: usize,
    pub import_files: usize,
    pub undeclared_in: Vec<String>,
    pub possible_uses: Vec<Place>,
    /// Nothing for a package that no manifest declares any more.
    pub named_in: Option<Vec<MentionPlace>>,
}

impl ChangedPackage {
    pub fn is_removed(&self) -> bool {
        self.package_files.iter().all(|file| file.kinds_now.is_empty())
    }
}

struct Import {
    file_path: String,
    is_type_only: bool,
}

struct Declared {
    declared_in: String,
    package: String,
}

pub(crate) fn find_changed_packages(
    before: &Side,
    now: &Side,
    files: &[ChangedFile],
    unread: &mut Unread,
) -> Result<Vec<ChangedPackage>, Problem> {
    let changes = find_changed_declarations(before.db, now.db, files)?;
    if changes.is_empty() {
        return Ok(Vec::new());
    }
    let modules: IndexSet<String> = changes.keys().map(|name| imported_name(name)).collect();
    let modules = list(modules);
    let mut declared: FxHashMap<String, Vec<Declared>> = FxHashMap::default();
    for (module, one) in rows(
        now.db,
        "SELECT DISTINCT declared_in, package, imported_as
         FROM declared_packages
         WHERE imported_as IN (SELECT value FROM json_each(?))",
        [&modules],
        |row| Ok((row.get(2)?, Declared { declared_in: row.get(0)?, package: row.get(1)? })),
    )? {
        declared.entry(module).or_default().push(one);
    }
    let mut imports: FxHashMap<String, Vec<Import>> = FxHashMap::default();
    for (module, one) in rows(
        now.db,
        "SELECT file_path, package, MIN(is_type_only)
         FROM package_imports
         WHERE package IN (SELECT value FROM json_each(?))
         GROUP BY package, file_path
         ORDER BY file_path",
        [&modules],
        |row| Ok((row.get(1)?, Import { file_path: row.get(0)?, is_type_only: row.get(2)? })),
    )? {
        imports.entry(module).or_default().push(one);
    }
    let mut mentions: FxHashMap<String, Vec<MentionPlace>> = FxHashMap::default();
    for (package, one) in rows(
        now.db,
        "SELECT file_path, line_number, package
         FROM package_mentions
         WHERE package IN (SELECT value FROM json_each(?))
         ORDER BY is_possible, file_path",
        [list(changes.keys())],
        |row| Ok((row.get(2)?, MentionPlace { file_path: row.get(0)?, line_start: row.get(1)? })),
    )? {
        mentions.entry(package).or_default().push(one);
    }

    let mut packages = Vec::new();
    for (name, package_files) in changes {
        let module = imported_name(&name);
        let declarations = declared.get(&module).map_or(&[][..], Vec::as_slice);
        let changed: FxHashSet<&str> = package_files.iter().map(|file| &*file.file_path).collect();
        let declaring: Vec<&str> = declarations
            .iter()
            .filter(|declaration| declaration.package == name)
            .map(|declaration| &*declaration.declared_in)
            .collect();
        let others: Vec<&str> =
            declaring.iter().copied().filter(|path| !changed.contains(path)).collect();
        let area = Area::new(&package_files, &others);
        let importers: Vec<&Import> = imports
            .get(&module)
            .into_iter()
            .flatten()
            .filter(|import| area.has(&import.file_path))
            .collect();
        let importing: FxHashSet<&str> = importers.iter().map(|one| &*one.file_path).collect();
        let is_other_file = |path: &str| area.has(path) && !importing.contains(path);
        let is_declared = |import: &Import| {
            declarations.iter().any(|declaration| {
                (declaration.package == module || import.is_type_only || module == "bun")
                    && is_below(folder_of(&declaration.declared_in), &import.file_path)
            })
        };
        let mut possible_uses = if builtin::is_builtin(&module) {
            read_imports_like_node(now.db, &module)?
        } else {
            vec![]
        };
        possible_uses.extend(unread.search(&[Sought::package(&module)])?);
        possible_uses.retain(|place| is_other_file(&place.file_path));
        packages.push(ChangedPackage {
            other_package_files: others.len(),
            import_files: importers.len(),
            undeclared_in: importers
                .iter()
                .filter(|import| (name == module || import.is_type_only) && !is_declared(import))
                .map(|import| import.file_path.clone())
                .collect(),
            possible_uses,
            named_in: (!declaring.is_empty()).then(|| {
                let places = mentions.get(&name).into_iter().flatten();
                places.filter(|place| is_other_file(&place.file_path)).cloned().collect()
            }),
            package_files,
            name,
        });
    }
    packages.sort_by(|a, b| {
        (b.undeclared_in.len(), b.possible_uses.len(), a.is_removed())
            .cmp(&(a.undeclared_in.len(), a.possible_uses.len(), b.is_removed()))
            .then_with(|| js::compare(&a.name, &b.name))
    });
    Ok(packages)
}

/// Node offers a module with that name too, so an import can mean either.
fn read_imports_like_node(db: &Connection, module: &str) -> rusqlite::Result<Vec<Place>> {
    rows(
        db,
        "SELECT file_path, MIN(line_number) FROM imports
         WHERE source IN (?, ?) AND file_path NOT IN (SELECT path FROM other_language_files)
         GROUP BY file_path ORDER BY file_path",
        [module, &format!("{module}/")],
        |row| Ok(Place { file_path: row.get(0)?, line_start: row.get(1)? }),
    )
}

/// The files for which the changed manifests speak, and not one of the others
/// that declare the same package.
struct Area<'a> {
    /// The deepest first, and whether it was changed.
    manifests: Vec<(&'a str, bool)>,
    has_others: bool,
}

impl<'a> Area<'a> {
    fn new(changed: &'a [PackageFileChange], others: &[&'a str]) -> Self {
        let changed: IndexSet<&str> = changed.iter().map(|file| &*file.file_path).collect();
        let mut manifests: Vec<(&str, bool)> = changed
            .into_iter()
            .map(|path| (path, true))
            .chain(others.iter().map(|path| (*path, false)))
            .collect();
        manifests.sort_by_key(|(path, _)| std::cmp::Reverse(js::utf16_len(path)));
        Self { manifests, has_others: !others.is_empty() }
    }

    fn has(&self, path: &str) -> bool {
        let nearest =
            self.manifests.iter().find(|(manifest, _)| is_below(folder_of(manifest), path));
        nearest.map_or(!self.has_others, |(_, is_changed)| *is_changed)
    }
}

fn folder_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

type Kinds = IndexMap<String, Vec<String>>;

fn find_changed_declarations(
    before: &Connection,
    now: &Connection,
    files: &[ChangedFile],
) -> rusqlite::Result<IndexMap<String, Vec<PackageFileChange>>> {
    let manifests: Vec<&ChangedFile> = files
        .iter()
        .filter(|file| file.after.as_deref().or(file.before.as_deref()).is_some_and(is_manifest))
        .collect();
    let mut found: IndexMap<String, Vec<PackageFileChange>> = IndexMap::new();
    if manifests.is_empty() {
        return Ok(found);
    }
    let own_now = read_own_names(now)?;
    let own_before = read_own_names(before)?;
    let olds: Vec<&str> = manifests.iter().filter_map(|file| file.before.as_deref()).collect();
    let news: Vec<&str> = manifests.iter().filter_map(|file| file.after.as_deref()).collect();
    let kinds_before = read_declared_kinds(before, &olds, |name| {
        own_now.contains(name) || own_before.contains(name)
    })?;
    let kinds_now = read_declared_kinds(now, &news, |name| own_now.contains(name))?;
    let nothing = Kinds::new();
    for ChangedFile { before, after } in manifests {
        let old = before.as_ref().map_or(Some(&nothing), |path| kinds_before.get(path));
        let current = after.as_ref().map_or(Some(&nothing), |path| kinds_now.get(path));
        // One that can't be read says nothing.
        let (Some(old), Some(current)) = (old, current) else { continue };
        let names: IndexSet<&String> = old.keys().chain(current.keys()).collect();
        for name in names {
            let kinds_before = old.get(name).cloned().unwrap_or_default();
            let kinds_now = current.get(name).cloned().unwrap_or_default();
            if kinds_before == kinds_now {
                continue;
            }
            let file_path = after.as_ref().or(before.as_ref()).cloned().unwrap_or_default();
            found.entry(name.clone()).or_default().push(PackageFileChange {
                file_path,
                kinds_before,
                kinds_now,
            });
        }
    }
    for changes in found.values_mut() {
        changes.sort_by(|a, b| js::compare(&a.file_path, &b.file_path));
    }
    Ok(found)
}

fn read_own_names(db: &Connection) -> rusqlite::Result<FxHashSet<String>> {
    let names = rows(
        db,
        "SELECT package_name FROM package_entries
         WHERE kind = 'package' AND package_name IS NOT NULL",
        [],
        |row| row.get(0),
    )?;
    Ok(names.into_iter().collect())
}

/// What each manifest declares that can be read, without packages of the
/// project itself.
fn read_declared_kinds(
    db: &Connection,
    paths: &[&str],
    is_left_out: impl Fn(&str) -> bool,
) -> rusqlite::Result<FxHashMap<String, Kinds>> {
    let declared: Vec<(String, Option<String>, Option<String>)> = rows(
        db,
        "SELECT e.declared_in, d.package, group_concat(d.kind)
         FROM json_each(?) wanted
         CROSS JOIN package_entries e ON e.declared_in = wanted.value AND e.kind = 'package'
         LEFT JOIN declared_packages d ON d.declared_in = e.declared_in
           AND d.version NOT GLOB 'workspace:*'
         GROUP BY e.declared_in, d.package",
        [list(paths)],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let mut found: FxHashMap<String, Kinds> = FxHashMap::default();
    for (path, name, kinds) in declared {
        let packages = found.entry(path).or_default();
        if let (Some(name), Some(kinds)) = (name, kinds)
            && !is_left_out(&name)
        {
            let mut kinds: Vec<String> = kinds.split(',').map(str::to_owned).collect();
            kinds.sort_unstable();
            packages.insert(name, kinds);
        }
    }
    Ok(found)
}
