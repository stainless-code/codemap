use indexmap::IndexSet;
use rusqlite::{Connection, params};
use serde_json::Value;

use super::ManifestFile;
use crate::json::texts;
use crate::own_source::FORMAT_FOLDERS;
use crate::paths::{folder_of, join, normalize};

const EXTENSIONS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
const BUILD_FOLDERS: [&str; 6] = ["dist/", "build/", "lib/", "out/", "esm/", "cjs/"];

/// One row for the package, and one for each file behind an entry.
pub(super) fn write_entries(
    db: &Connection,
    manifest: &ManifestFile,
    files: &IndexSet<String>,
    is_in_workspace: bool,
) -> rusqlite::Result<()> {
    let name = manifest.name();
    let is_private = manifest.is_marked_private()
        || name.is_none()
        || is_in_workspace && is_of_no_use_outside(manifest);
    let mut insert = db.prepare_cached(
        "INSERT INTO package_entries
           (declared_in, package_name, is_private, kind, subpath, file_path)
         VALUES (?, ?, ?, ?, ?, ?)",
    )?;
    let none = None::<&str>;
    insert.execute(params![manifest.path, name, is_private, "package", none, none])?;
    for (subpath, target) in declared_entries(manifest) {
        for (file, star) in sources_of(folder_of(&manifest.path), target, files) {
            let subpath =
                star.map_or_else(|| subpath.to_owned(), |star| subpath.replace('*', star));
            insert.execute(params![manifest.path, name, is_private, "export", subpath, file])?;
        }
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
    for field in ["main", "module", "types", "typings"] {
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
    if let Some(rest) = BUILD_FOLDERS.iter().find_map(|build| relative.strip_prefix(build)) {
        candidates.push(format!("src/{rest}"));
        candidates.push(rest.to_owned());
        if let Some((_, rest)) =
            rest.split_once('/').filter(|(format, _)| FORMAT_FOLDERS.contains(format))
        {
            candidates.push(format!("src/{rest}"));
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
    source.map(|file| (file.as_str(), None)).into_iter().collect()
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
    fn extensions_of_declarations_go_as_one() {
        assert_eq!(without_extension("a.d.ts"), "a");
        assert_eq!(without_extension("a.b.mjs"), "a.b");
        assert_eq!(without_extension("a.css"), "a.css");
        assert_eq!(without_extension("ts"), "ts");
    }
}
