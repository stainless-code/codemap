//! Which of the changed files can be compared, and why the others can't.

use codemap_commits::ChangedFile;
use codemap_db::{UNREAD_MANIFESTS, rusqlite};
use codemap_modules::is_manifest;
use codemap_text::{has_go_ending, has_python_ending, js};
use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::compare::{Change, Side};
use crate::sql::{list, rows};

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct WithoutCode {
    pub extension: String,
    pub files: usize,
}

#[derive(Debug, Default)]
pub(crate) struct Sorted<'a> {
    pub(crate) compared: Vec<&'a ChangedFile>,
    pub(crate) tests: usize,
    pub(crate) without_code: Vec<WithoutCode>,
    pub(crate) not_indexed: Vec<String>,
    pub(crate) not_parsed: Vec<String>,
    pub(crate) not_in_base_index: Vec<String>,
}

#[derive(Clone, Copy)]
struct Indexed {
    is_test: bool,
    is_broken: bool,
}

fn read_indexed(side: &Side, paths: &[&str]) -> rusqlite::Result<FxHashMap<String, Indexed>> {
    let found: Vec<(String, bool)> = rows(
        side.db,
        "SELECT f.path, f.path IN (SELECT file_path FROM parse_errors)
         FROM json_each(?) wanted CROSS JOIN files f ON f.path = wanted.value",
        [list(paths)],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let broken: FxHashSet<String> = if paths.iter().any(|path| is_manifest(path)) {
        rows(side.db, UNREAD_MANIFESTS, [], |row| row.get(0))?.into_iter().collect()
    } else {
        FxHashSet::default()
    };
    let state = |(path, has_errors): (String, bool)| {
        let indexed = Indexed {
            is_test: side.test_files.contains(&path) && !is_manifest(&path),
            is_broken: has_errors || broken.contains(&path),
        };
        (path, indexed)
    };
    Ok(found.into_iter().map(state).collect())
}

/// `compared_elsewhere` are manifests and lock files whose packages are listed.
pub(crate) fn sort_files<'a>(
    before: &Side,
    now: &Side,
    files: &'a [ChangedFile],
    compared_elsewhere: &FxHashSet<&str>,
) -> rusqlite::Result<Sorted<'a>> {
    let olds: Vec<&str> = files.iter().filter_map(|file| file.before.as_deref()).collect();
    let news: Vec<&str> = files.iter().filter_map(|file| file.after.as_deref()).collect();
    let (in_base, in_now) = (read_indexed(before, &olds)?, read_indexed(now, &news)?);
    let mut sorted = Sorted::default();
    let mut by_extension: IndexMap<&str, usize> = IndexMap::new();
    for file in files {
        let Some(path) = file.after.as_deref().or(file.before.as_deref()) else { continue };
        let old = file.before.as_ref().and_then(|path| in_base.get(path));
        let current = file.after.as_ref().and_then(|path| in_now.get(path));
        let is_broken = [old, current].into_iter().flatten().any(|indexed| indexed.is_broken);
        if compared_elsewhere.contains(path) {
            continue;
        }
        let is_code = is_code(path) || is_other_code(path) && current.or(old).is_some();
        match current.or(old) {
            _ if !is_code && !is_manifest(path) => {
                *by_extension.entry(extension(path)).or_default() += 1;
            }
            None => sorted.not_indexed.push(path.to_owned()),
            Some(indexed) if indexed.is_test => sorted.tests += 1,
            Some(_) if is_broken => sorted.not_parsed.push(path.to_owned()),
            Some(_) if file.before.is_some() && old.is_none() => {
                sorted.not_in_base_index.push(path.to_owned());
            }
            Some(_) if !is_code => *by_extension.entry(extension(path)).or_default() += 1,
            Some(_) => sorted.compared.push(file),
        }
    }
    for list in [&mut sorted.not_indexed, &mut sorted.not_parsed, &mut sorted.not_in_base_index] {
        list.sort_unstable_by(|a, b| js::compare(a, b));
    }
    sorted.without_code = by_extension
        .into_iter()
        .map(|(extension, files)| WithoutCode { extension: extension.to_owned(), files })
        .collect();
    sorted.without_code.sort_by(|a, b| {
        b.files.cmp(&a.files).then_with(|| js::compare(&a.extension, &b.extension))
    });
    Ok(sorted)
}

fn is_code(path: &str) -> bool {
    const CODE: [&str; 12] = [
        ".ts", ".tsx", ".js", ".jsx", ".cts", ".mts", ".cjs", ".mjs", ".ctsx", ".mtsx", ".cjsx",
        ".mjsx",
    ];
    CODE.iter().any(|ending| path.ends_with(ending))
}

/// In a language that the project can leave out of its index.
fn is_other_code(path: &str) -> bool {
    has_python_ending(path) || has_go_ending(path)
}

/// `extname` of Node: a name that starts with its only dot has none.
fn extension(path: &str) -> &str {
    let name = path.trim_end_matches('/');
    let name = name.rsplit_once('/').map_or(name, |(_, name)| name);
    match name.rfind('.') {
        Some(dot) if dot > 0 && name != ".." => &name[dot..],
        _ => "",
    }
}

pub(crate) fn find_files_without_change(files: &[&ChangedFile], changes: &[Change]) -> Vec<String> {
    let with_change: FxHashSet<&str> = changes
        .iter()
        .flat_map(|change| [&change.before, &change.after])
        .flatten()
        .map(|declaration| &*declaration.file_path)
        .collect();
    let has_change =
        |path: &Option<String>| path.as_deref().is_some_and(|path| with_change.contains(path));
    let mut paths: Vec<String> = files
        .iter()
        .filter(|file| !has_change(&file.before) && !has_change(&file.after))
        .filter_map(|file| file.after.clone().or_else(|| file.before.clone()))
        .collect();
    paths.sort_unstable_by(|a, b| js::compare(a, b));
    paths
}
