use indexmap::{IndexMap, IndexSet};
use rusqlite::{Connection, params};
use serde_json::Value;

use super::ManifestFile;
use crate::json::texts;
use crate::own_source::FORMAT_FOLDERS;
use crate::paths::{folder_of, join, normalize};

const EXTENSIONS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
/// Also with something behind it: `dist-cjs/`, `lib-commonjs/`.
const BUILD_FOLDERS: [&str; 7] = ["dist", "build", "lib", "out", "esm", "cjs", "es"];

/// No build of a package begins in one of these.
const NOT_FOR_USERS: [&str; 18] = [
    "__fixtures__",
    "__mocks__",
    "__tests__",
    "benchmark",
    "benchmarks",
    "demo",
    "demos",
    "doc",
    "docs",
    "e2e",
    "example",
    "examples",
    "fixtures",
    "playground",
    "scripts",
    "spec",
    "test",
    "tests",
];

/// One row for the package, and one for each file behind an entry.
pub(super) fn write_entries(
    db: &Connection,
    manifest: &ManifestFile,
    files: &IndexSet<String>,
    is_in_workspace: bool,
) -> rusqlite::Result<()> {
    let name = manifest.name();
    // Somebody publishes the folder of its build, and `private` only keeps this folder
    // from being published by mistake.
    let is_published = manifest.fields.contains_key("publishConfig");
    let is_private = manifest.is_marked_private() && !is_published
        || name.is_none()
        || is_in_workspace && is_of_no_use_outside(manifest);
    let mut insert = db.prepare_cached(
        "INSERT INTO package_entries
           (declared_in, package_name, is_private, kind, subpath, file_path)
         VALUES (?, ?, ?, ?, ?, ?)",
    )?;
    let none = None::<&str>;
    insert.execute(params![manifest.path, name, is_private, "package", none, none])?;
    let mut open: IndexMap<&str, bool> = IndexMap::new();
    for (subpath, target) in declared_entries(manifest) {
        let is_code = without_extension(target).len() < target.len();
        let sources = sources_of(folder_of(&manifest.path), target, files);
        *open.entry(subpath).or_insert(true) &= is_code && sources.is_empty();
        for (file, star) in sources {
            let subpath =
                star.map_or_else(|| subpath.to_owned(), |star| subpath.replace('*', star));
            insert.execute(params![manifest.path, name, is_private, "export", subpath, file])?;
        }
    }
    // Nobody can tell what the package offers there.
    for (subpath, _) in open.into_iter().filter(|(_, is_open)| *is_open) {
        insert.execute(params![manifest.path, name, is_private, "export", subpath, none])?;
    }
    Ok(())
}

/// Node runs no TypeScript below `node_modules`. So a package whose entries are
/// its sources is only for the workspace, unless something says how to publish it.
fn is_of_no_use_outside(manifest: &ManifestFile) -> bool {
    const FOR_OTHERS: [&str; 3] = ["bin", "files", "publishConfig"];
    if FOR_OTHERS.iter().any(|field| manifest.fields.contains_key(*field)) {
        return false;
    }
    let entries = declared_entries(manifest);
    let is_source = |target: &str| {
        let is_code = without_extension(target).len() < target.len();
        is_code.then(|| {
            [".ts", ".tsx", ".mts", ".cts"].iter().any(|end| target.ends_with(end))
                && !target.contains(".d.")
        })
    };
    let mut kinds = entries.iter().filter_map(|(_, target)| is_source(target)).peekable();
    kinds.peek().is_some() && kinds.all(|is_source| is_source)
}

/// Subpath and target.
fn declared_entries(manifest: &ManifestFile) -> Vec<(&str, &str)> {
    let mut entries = Vec::new();
    let mut add = |subpath, value| {
        entries.extend(texts(value).into_iter().map(|target| (subpath, target)));
    };
    match manifest.fields.get("exports") {
        Some(Value::Object(exports)) if exports.keys().any(|key| key.starts_with('.')) => {
            for (subpath, value) in exports {
                add(subpath.as_str(), value);
            }
        }
        Some(exports) => add(".", exports),
        None => {}
    }
    // `source` is what microbundle and Parcel build it from.
    for field in ["main", "module", "types", "typings", "source"] {
        if let Some(value) = manifest.fields.get(field) {
            add(".", value);
        }
    }
    entries
}

/// The files behind a target, and what its `*` stands for. Most targets are
/// built files, so it looks for the source at the usual places.
fn sources_of<'a>(
    folder: &str,
    target: &str,
    files: &'a IndexSet<String>,
) -> Vec<(&'a str, Option<&'a str>)> {
    let relative = normalize(target);
    if relative.starts_with("..") || relative.starts_with('/') {
        return Vec::new();
    }
    let mut candidates = vec![relative.clone()];
    if let Some((before, rest)) = around_build(&relative) {
        candidates.push(format!("{before}src/{rest}"));
        candidates.push(format!("{before}{rest}"));
        if let Some((_, rest)) =
            rest.split_once('/').filter(|(format, _)| FORMAT_FOLDERS.contains(format))
        {
            candidates.push(format!("{before}src/{rest}"));
            // A `*` alone would be every file of the package.
            if !rest.contains('*') {
                candidates.push(format!("{before}{rest}"));
            }
        }
    }
    if relative.contains('*') {
        let patterns: Vec<String> =
            candidates.iter().map(|path| join(folder, without_extension(path))).collect();
        let star_in =
            |file| patterns.iter().find_map(|pattern| star_of(pattern, without_extension(file)));
        let found = files.iter().map(String::as_str);
        return found.filter_map(|file| Some((file, Some(star_in(file)?)))).collect();
    }
    let source = candidates.iter().find_map(|path| {
        files.get(&join(folder, path)).or_else(|| {
            let base = join(folder, without_extension(path));
            ["", "/index"].iter().find_map(|end| {
                EXTENSIONS
                    .iter()
                    .find_map(|extension| files.get(&format!("{base}{end}.{extension}")))
            })
        })
    });
    let source = source.map(String::as_str).or_else(|| named_like(folder, &relative, files));
    let script = source.and_then(|file| script_of(file, files));
    source.into_iter().chain(script).map(|file| (file, None)).collect()
}

/// `hooks/index.js` beside a `hooks/index.d.ts` that somebody wrote: it is what runs.
fn script_of<'a>(declaration: &str, files: &'a IndexSet<String>) -> Option<&'a str> {
    let ends = [(".d.ts", ".js"), (".d.mts", ".mjs"), (".d.cts", ".cjs")];
    let script = ends
        .iter()
        .find_map(|(end, script)| Some(format!("{}{script}", declaration.strip_suffix(end)?)))?;
    files.get(&script).map(String::as_str)
}

/// What stands before and behind the folder of the build: `web/` and `a.js` for
/// `web/dist/a.js`.
fn around_build(target: &str) -> Option<(&str, &str)> {
    let mut start = 0;
    for folder in target.split_inclusive('/').filter(|part| part.ends_with('/')) {
        let end = start + folder.len();
        let name = folder.trim_end_matches('/').split(['-', '_']).next();
        if name.is_some_and(|name| BUILD_FOLDERS.contains(&name)) {
            return Some((&target[..start], &target[end..]));
        }
        start = end;
    }
    None
}

/// A build can take its files from any folder: `dist/router.mjs` from
/// `source/router.ts` or `source/router/index.ts`. Only the one nearest to the top of
/// the package. In vant, whose tool writes the entry, the nearest `index.ts` is that of
/// the tests.
fn named_like<'a>(folder: &str, target: &str, files: &'a IndexSet<String>) -> Option<&'a str> {
    around_build(target)?;
    let (_, name) = without_extension(target).rsplit_once('/')?;
    let start = if folder == "." { String::new() } else { format!("{folder}/") };
    let depth = |file: &str| file.matches('/').count();
    let mut found: Vec<&str> = files
        .iter()
        .map(String::as_str)
        .filter(|file| {
            let source = without_extension(file);
            let is_code = source.len() < file.len();
            let source =
                source.strip_suffix("/index").filter(|_| name != "index").unwrap_or(source);
            let is_named = is_code && source.rsplit('/').next() == Some(name);
            is_named && file.strip_prefix(&start).is_some_and(is_for_users)
        })
        .collect();
    found.sort_by_key(|file| depth(file));
    match found[..] {
        [first] => Some(first),
        [first, second, ..] if depth(first) < depth(second) => Some(first),
        _ => None,
    }
}

fn is_for_users(path: &str) -> bool {
    folder_of(path).split('/').all(|folder| !NOT_FOR_USERS.contains(&folder))
}

/// `.d.ts` counts as one extension.
fn without_extension(path: &str) -> &str {
    let extension = EXTENSIONS
        .iter()
        .chain(&["mtsx", "ctsx", "mjsx", "cjsx"])
        .find_map(|extension| path.strip_suffix(extension)?.strip_suffix('.'));
    extension.map_or(path, |path| path.strip_suffix(".d").unwrap_or(path))
}

/// Every `*` stands for the same text.
fn star_of<'a>(pattern: &str, path: &'a str) -> Option<&'a str> {
    let (before, after) = pattern.split_once('*')?;
    let stars = after.matches('*').count() + 1;
    let length = path.len().checked_sub(pattern.len() - stars)?;
    let star = path.strip_prefix(before)?.get(..length / stars)?;
    let is_match = length % stars == 0 && path == pattern.replace('*', star);
    is_match.then_some(star)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_star_stands_for_the_same_text_everywhere() {
        assert_eq!(star_of("src/*", "src/a/b"), Some("a/b"));
        assert_eq!(star_of("src/*/*", "src/a/a"), Some("a"));
        assert_eq!(star_of("src/*/*", "src/a/b"), None);
        assert_eq!(star_of("src/*", "lib/a"), None);
        assert_eq!(star_of("*", ""), Some(""));
    }

    #[test]
    fn a_folder_of_a_build_can_say_for_whom_it_is() {
        for target in ["dist/a.js", "dist-cjs/a.js", "lib-commonjs/a.js", "es/a.js"] {
            assert_eq!(around_build(target), Some(("", "a.js")), "{target}");
        }
        assert_eq!(around_build("web/dist/esm/a.js"), Some(("web/", "esm/a.js")));
        for target in ["a.js", "library/a.js", "src/dist.js"] {
            assert_eq!(around_build(target), None, "{target}");
        }
    }

    #[test]
    fn extensions_of_declarations_go_as_one() {
        assert_eq!(without_extension("a.d.ts"), "a");
        assert_eq!(without_extension("a.b.mjs"), "a.b");
        assert_eq!(without_extension("a.css"), "a.css");
        assert_eq!(without_extension("ts"), "ts");
    }
}
