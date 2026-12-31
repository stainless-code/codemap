//! The setting `testReads`: tests that read files instead of importing them.

use std::fs;
use std::path::Path;

use codemap_project::config::TestReads;
use codemap_text::{js, near_pattern};

use super::TestFilter;
use crate::glob;

struct Link {
    test: String,
    globs: Vec<String>,
}

#[derive(Default)]
pub(super) struct Assessment {
    pub(super) warnings: Vec<String>,
    /// The tests that read a changed file.
    pub(super) selected: Vec<String>,
    /// Whether there would be one without the filter.
    pub(super) has_any: bool,
}

pub(super) fn assess(
    root: &Path,
    settings: &[TestReads],
    changed: &[String],
    filter: &TestFilter,
) -> Assessment {
    let mut found = Assessment::default();
    for Link { test, globs } in settings.iter().filter_map(link_of) {
        let is_there = root.join(&test).exists();
        if !is_there {
            let hint = near_on_disk(root, &test);
            found.warnings.push(format!("testReads entry for {test}: test file not found.{hint}"));
        }
        let is_read = globs.iter().any(|glob| changed.iter().any(|path| glob::matches(glob, path)));
        if !is_read {
            let missing = globs.iter().filter(|glob| !matches_any_on_disk(root, glob));
            found.warnings.extend(missing.map(|glob| {
                let hint = near_on_disk(root, glob);
                format!("testReads entry for {test}: glob \"{glob}\" matches no file.{hint}")
            }));
        } else if is_there {
            found.has_any = true;
            if filter.takes_declared(&test) {
                found.selected.push(test);
            }
        }
    }
    found
}

/// Those of the setting whose test is there.
pub(super) struct Readers(Vec<Link>);

impl Readers {
    pub(super) fn of(root: &Path, settings: &[TestReads]) -> Self {
        let links = settings.iter().filter_map(link_of);
        Self(links.filter(|link| root.join(&link.test).exists()).collect())
    }

    pub(super) fn read(&self, path: &str) -> bool {
        self.0.iter().flat_map(|link| &link.globs).any(|glob| glob::matches(glob, path))
    }
}

fn link_of(TestReads { test, globs }: &TestReads) -> Option<Link> {
    let plain = |path: &String| {
        let path = js::trim(path);
        path.strip_prefix('.')
            .filter(|rest| rest.starts_with('/'))
            .map_or(path, |rest| rest.trim_start_matches('/'))
            .to_owned()
    };
    let globs: Vec<_> = globs.iter().map(plain).filter(|glob| !glob.is_empty()).collect();
    let test = Some(plain(test)).filter(|test| !test.is_empty() && !globs.is_empty())?;
    Some(Link { test, globs })
}

/// What the setting says about files that aren't there.
pub fn wrong_test_reads(root: &Path, settings: &[TestReads]) -> Vec<String> {
    assess(root, settings, &[], &TestFilter::default()).warnings
}

fn matches_any_on_disk(root: &Path, glob: &str) -> bool {
    has_on_disk(root, |path| glob::matches(glob, path))
}

fn near_on_disk(root: &Path, pattern: &str) -> String {
    let mut files = Vec::new();
    has_on_disk(root, |path| {
        files.push(path.to_owned());
        false
    });
    near_pattern(pattern, &files.iter().map(String::as_str).collect::<Vec<_>>())
}

/// Whether one of the files is it.
fn has_on_disk(root: &Path, mut is_it: impl FnMut(&str) -> bool) -> bool {
    let mut open = vec![String::new()];
    while let Some(folder) = open.pop() {
        let entries = fs::read_dir(root.join(&folder)).into_iter().flatten().flatten();
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = if folder.is_empty() { name.clone() } else { format!("{folder}/{name}") };
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                if !matches!(&*name, ".git" | "node_modules") {
                    open.push(path);
                }
            } else if is_it(&path) {
                return true;
            }
        }
    }
    false
}
