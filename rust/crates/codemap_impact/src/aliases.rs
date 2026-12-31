//! Imports that lead to no file of the index, although one may be meant.

use std::collections::BTreeSet;
use std::sync::LazyLock;

use codemap_modules::paths::{folder_of, name_of};
use codemap_modules::{Modules, NamedImport, is_built_in, package_name};
use codemap_project::jsonc;
use regex::Regex;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::sql::rows;

/// <https://docs.npmjs.com/cli/configuring-npm/package-json#name>
pub(crate) static PACKAGE_NAME: LazyLock<Regex> = LazyLock::new(|| {
    let name = r"(?i)^(?:@[a-z\d][A-Za-z0-9_.~-]*/)?[a-z\d][A-Za-z0-9_.-]*(?:/|$)";
    Regex::new(name).expect("a valid pattern")
});

/// SvelteKit, Nuxt, Nuxt I18n and unplugin-icons make these modules up.
/// <https://svelte.dev/docs/kit/$app-environment>,
/// <https://nuxt.com/docs/4.x/guide/concepts/auto-imports>,
/// <https://i18n.nuxtjs.org>, <https://github.com/unplugin/unplugin-icons>
const MADE_UP: [&str; 9] = [
    "$app",
    "$env",
    "$service-worker",
    "#imports",
    "#components",
    "#app",
    "#build",
    "#i18n",
    "~icons",
];

/// The packages of a workspace of Deno, by name, with their folders.
pub struct DenoPackages(FxHashMap<String, Vec<String>>);

const DENO_CONFIGS: [&str; 2] = ["deno.json", "deno.jsonc"];

impl DenoPackages {
    /// Looks into the folders only below a config of Deno.
    pub fn read(db: &Connection, modules: &Modules) -> rusqlite::Result<Self> {
        let mut found: FxHashMap<String, Vec<String>> = FxHashMap::default();
        let root = modules.root();
        if !DENO_CONFIGS.iter().any(|name| codemap_disk::is_file(&root.join(name))) {
            return Ok(Self(found));
        }
        let files = all_files(db)?;
        let folders: BTreeSet<&str> = files.iter().map(|file| folder_of(file)).collect();
        for folder in folders {
            let mut texts = DENO_CONFIGS.iter().filter_map(|name| {
                codemap_disk::read_to_string(&root.join(folder).join(name)).ok()
            });
            let config = texts.find_map(|text| jsonc::parse(&text).ok());
            if let Some(name) = config.as_ref().and_then(|config| config.get("name")?.as_str()) {
                found.entry(name.to_owned()).or_default().push(folder.to_owned());
            }
        }
        Ok(Self(found))
    }

    pub fn has(&self, specifier: &str) -> bool {
        self.0.contains_key(package_name(specifier))
    }

    /// Whether one of the files is in the package that `specifier` names.
    fn has_one_of(&self, specifier: &str, files: &[String]) -> bool {
        self.0.get(package_name(specifier)).is_some_and(|folders| {
            folders.iter().any(|folder| {
                files.iter().any(|file| {
                    folder == "."
                        || file.strip_prefix(&**folder).is_some_and(|rest| rest.starts_with('/'))
                })
            })
        })
    }
}

const SCRIPT_PARTS: [&str; 4] = ["astro", "mdx", "svelte", "vue"];

/// Tells whether an import that leads nowhere may mean a file of the project,
/// through an alias that nobody could follow. Most answers don't need to know,
/// so it reads the index only when it has to.
pub(crate) struct UnfollowedImports<'db> {
    db: &'db Connection,
    packages: Option<FxHashSet<String>>,
    /// `c`, `b/c` and `a/b/c` for `a/b/c.ts`.
    paths: Option<FxHashSet<String>>,
}

impl<'db> UnfollowedImports<'db> {
    pub(crate) fn new(db: &'db Connection) -> Self {
        Self { db, packages: None, paths: None }
    }

    pub(crate) fn has(&mut self, specifier: &str) -> rusqlite::Result<bool> {
        if is_made_up(specifier) || is_built_in(specifier) {
            return Ok(false);
        }
        if !PACKAGE_NAME.is_match(specifier) {
            return Ok(true);
        }
        let packages = match &mut self.packages {
            Some(packages) => packages,
            packages => packages.insert(declared_packages(self.db)?),
        };
        if packages.contains(package_name(specifier)) {
            return Ok(false);
        }
        let paths = match &mut self.paths {
            Some(paths) => paths,
            paths => paths.insert(ends_of_paths(&all_files(self.db)?)),
        };
        Ok(paths.contains(path_behind_alias(specifier)))
    }
}

/// Imports through an alias that lead nowhere, although a file of the project
/// has that name.
pub fn unfollowed_aliases(
    db: &Connection,
    modules: &Modules,
) -> rusqlite::Result<Vec<NamedImport>> {
    let mut unresolved = unresolved_names(db)?;
    if unresolved.is_empty() {
        return Ok(unresolved);
    }
    let packages = declared_packages(db)?;
    let of_deno = DenoPackages::read(db, modules)?;
    let files = all_files(db)?;
    let paths = ends_of_paths(&files);
    unresolved.retain(|NamedImport { file, specifier, .. }| {
        if of_deno.has(specifier) {
            return true;
        }
        let can_be_package = PACKAGE_NAME.is_match(specifier);
        !(can_be_package && packages.contains(package_name(specifier)))
            && paths.contains(path_behind_alias(specifier))
            && (!can_be_package
                || modules.has_alias_into_project(file, specifier)
                || !is_built_in(specifier) && names_a_folder(specifier, &files))
    });
    Ok(unresolved)
}

/// Imports that look like those of an undeclared package, although `paths` of
/// a tsconfig lead them into the project. No file is there, as before a tool
/// has written it.
pub fn aliases_without_a_file(
    db: &Connection,
    modules: &Modules,
) -> rusqlite::Result<Vec<NamedImport>> {
    let mut unresolved = unresolved_names(db)?;
    if unresolved.is_empty() {
        return Ok(unresolved);
    }
    let packages = declared_packages(db)?;
    unresolved.retain(|NamedImport { file, specifier, .. }| {
        PACKAGE_NAME.is_match(specifier)
            && !packages.contains(package_name(specifier))
            && modules.has_alias_into_project(file, specifier)
    });
    Ok(unresolved)
}

/// Imports that nobody could follow and that may mean one of `reached`. In order
/// of the files that they are in, without `reached` itself.
pub fn aliases_that_may_lead_to(
    db: &Connection,
    modules: &Modules,
    reached: &[String],
) -> rusqlite::Result<Vec<NamedImport>> {
    let mut unresolved = unresolved_names(db)?;
    if unresolved.is_empty() {
        return Ok(unresolved);
    }
    let packages = declared_packages(db)?;
    let of_deno = DenoPackages::read(db, modules)?;
    let paths = ends_of_paths(reached);
    let known: FxHashSet<&str> = reached.iter().map(String::as_str).collect();
    unresolved.retain(|NamedImport { file, specifier, .. }| {
        if of_deno.has(specifier) {
            return !known.contains(&**file) && of_deno.has_one_of(specifier, reached);
        }
        let can_be_package = PACKAGE_NAME.is_match(specifier);
        !known.contains(&**file)
            && paths.contains(path_behind_alias(specifier))
            && !(can_be_package && packages.contains(package_name(specifier)))
            && (!can_be_package
                || modules.has_alias_into_project(file, specifier)
                || !is_built_in(specifier) && names_a_folder(specifier, reached))
    });
    unresolved.sort_by(|a, b| (&a.file, &a.specifier).cmp(&(&b.file, &b.specifier)));
    unresolved.dedup_by(|a, b| (&a.file, &a.specifier) == (&b.file, &b.specifier));
    Ok(unresolved)
}

fn unresolved_names(db: &Connection) -> rusqlite::Result<Vec<NamedImport>> {
    let mut unresolved = rows(db, UNRESOLVED, [], |row| {
        let (file, specifier, is_type_only) = (row.get(0)?, row.get(1)?, row.get(2)?);
        Ok(NamedImport { file, specifier, is_type_only })
    })?;
    unresolved.retain(|import| {
        !import.specifier.starts_with(['.', '/']) && !is_made_up(&import.specifier)
    });
    Ok(unresolved)
}

/// `pg-face/table` can mean `src/pg-face/src/table.js`: a bundler has aliases
/// that look like packages. A name alone says too little: `zod` is a package,
/// also beside a `src/zod.ts`.
pub(crate) fn names_a_folder(specifier: &str, files: &[String]) -> bool {
    let Some((folder, _)) = specifier.split_once('/') else { return false };
    let path = path_behind_alias(specifier);
    files.iter().map(|file| imported_path(file)).any(|file| {
        file.split('/').any(|part| part == folder)
            && file.strip_suffix(path).is_some_and(|start| start.is_empty() || start.ends_with('/'))
    })
}

const UNRESOLVED: &str = "
    SELECT file_path, source, is_type_only FROM imports
    WHERE resolved_path IS NULL AND file_path NOT IN (SELECT path FROM other_language_files)
    UNION ALL
    SELECT file_path, re_export_source, 0 FROM exports
    WHERE re_export_source IS NOT NULL AND re_export_resolved_path IS NULL
      AND file_path NOT IN (SELECT path FROM other_language_files)
    UNION ALL
    SELECT file_path, source_text, 0 FROM dynamic_imports
    WHERE source_kind = 'literal' AND source_text IS NOT NULL AND resolved_path IS NULL
      AND file_path NOT IN (SELECT path FROM other_language_files)";

pub(crate) fn declared_packages(db: &Connection) -> rusqlite::Result<FxHashSet<String>> {
    let packages = rows(db, "SELECT DISTINCT package FROM declared_packages", [], |row| row.get(0));
    Ok(packages?.into_iter().collect())
}

pub(crate) fn all_files(db: &Connection) -> rusqlite::Result<Vec<String>> {
    rows(db, "SELECT path FROM files", [], |row| row.get(0))
}

fn ends_of_paths(files: &[String]) -> FxHashSet<String> {
    let mut ends = FxHashSet::default();
    for file in files {
        let stem = without_ending(file);
        if stem.len() == file.len() {
            continue;
        }
        let path = without_index(stem);
        ends.insert(path.to_owned());
        ends.extend(path.match_indices('/').map(|(slash, _)| path[slash + 1..].to_owned()));
    }
    ends
}

/// Whether an import of `specifier` can mean `file`, going by the name alone.
pub(crate) fn is_named_like_file(specifier: &str, file: &str) -> bool {
    name_of(imported_path(specifier)) == name_of(imported_path(file))
}

pub(crate) fn is_made_up(specifier: &str) -> bool {
    let start = specifier.split('/').next().unwrap_or(specifier);
    MADE_UP.contains(&start) || specifier.contains(':')
}

/// `ui/button` for `@/ui/button.tsx` and `~app/ui/button?raw`.
pub(crate) fn path_behind_alias(specifier: &str) -> &str {
    let path = imported_path(specifier.split('?').next().unwrap_or(specifier));
    let path = path.split_once('/').map_or(path, |(_, path)| path);
    path.trim_start_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_')
}

pub(crate) fn imported_path(path: &str) -> &str {
    without_index(without_ending(path))
}

fn without_index(path: &str) -> &str {
    path.strip_suffix("/index").filter(|path| !path.is_empty()).unwrap_or(path)
}

/// `a/b` also for `a/b.svelte.ts`, which `import "./b.svelte"` means.
fn without_ending(path: &str) -> &str {
    ending_of(without_code_ending(path), |ending| SCRIPT_PARTS.contains(&ending))
}

/// `a/b` for `a/b.ts` and `a/b.d.ts`.
pub(crate) fn without_code_ending(path: &str) -> &str {
    ending_of(path, is_code_ending)
}

fn ending_of(path: &str, is_ending: impl Fn(&str) -> bool) -> &str {
    match path.rsplit_once('.') {
        Some((stem, ending)) if is_ending(ending) => stem.strip_suffix(".d").unwrap_or(stem),
        _ => path,
    }
}

/// `js`, `ts`, `jsx`, `tsx`, also with `c` or `m` before it.
fn is_code_ending(ending: &str) -> bool {
    let plain = ending.strip_prefix(['c', 'm']).unwrap_or(ending);
    matches!(plain, "js" | "ts" | "jsx" | "tsx")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ending_is_not_part_of_the_name() {
        for (path, stem) in [
            ("a/b.ts", "a/b"),
            ("a/b.d.mts", "a/b"),
            ("a/b.cjs", "a/b"),
            ("a/b.vue", "a/b.vue"),
            ("a.b/c", "a.b/c"),
        ] {
            assert_eq!(without_code_ending(path), stem);
        }
        assert!(is_named_like_file("@/ui/button/index.vue", "src/button.ts"));
        assert!(is_named_like_file("$lib/stores.svelte", "src/lib/stores.svelte.ts"));
    }

    #[test]
    fn an_alias_of_a_bundler_has_the_name_of_a_folder() {
        let files = ["src/pg-face/src/table.js", "lib/utils/index.ts"].map(str::to_owned);
        for (specifier, is_folder) in [
            ("pg-face/table", true),
            ("pg-face/chair", false),
            ("other/table", false),
            ("utils/index", true),
            ("utils", false),
        ] {
            assert_eq!(names_a_folder(specifier, &files), is_folder, "{specifier}");
        }
    }

    #[test]
    fn an_alias_stands_before_the_path() {
        for (specifier, path) in [
            ("@/ui/button.tsx", "ui/button"),
            ("~app/ui/button?raw", "ui/button"),
            ("#lib", "lib"),
            ("@scope/@part/a", "part/a"),
        ] {
            assert_eq!(path_behind_alias(specifier), path);
        }
        assert!(is_made_up("#app/a") && is_made_up("virtual:a") && !is_made_up("#apps/a"));
    }
}
