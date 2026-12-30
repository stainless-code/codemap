//! Every file of the project that holds text.

use std::fs;
use std::path::Path;

use codemap_project::config::DEFAULT_EXCLUDE;
use codemap_project::{Config, Refusal, git, state};
use codemap_text::js;

/// A larger one was written by a tool.
const BIGGEST: u64 = 1_000_000;
/// A zero byte in here means that it's no text.
const HEAD: usize = 8000;

pub(crate) struct Files<'a> {
    root: &'a Path,
    pub(crate) paths: Vec<String>,
}

impl<'a> Files<'a> {
    /// Those that Git doesn't ignore, or else all but the usual folders.
    pub(crate) fn list(config: &'a Config) -> Result<Self, Refusal> {
        let root = &*config.root;
        let mut paths: Vec<String> = match git::list_files(root, &[])? {
            Some(listed) => listed.into_iter().collect(),
            None => walk(config),
        };
        paths.retain(|path| !state::is_written_by_codemap(root, &config.state_dir, path));
        paths.sort_unstable_by(|a, b| js::compare(a, b));
        Ok(Self { root, paths })
    }

    pub(crate) fn read(&self, path: &str) -> Option<String> {
        let path = self.root.join(path);
        // Also no pipe, which would wait for a writer.
        #[expect(clippy::filetype_is_file, reason = "a pipe would be read forever")]
        let is_small_file = path
            .symlink_metadata()
            .is_ok_and(|found| found.file_type().is_file() && found.len() <= BIGGEST);
        let bytes = is_small_file.then(|| fs::read(path).ok()).flatten()?;
        let is_text = !bytes.iter().take(HEAD).any(|byte| *byte == 0);
        is_text.then(|| String::from_utf8_lossy(&bytes).into_owned())
    }
}

fn walk(config: &Config) -> Vec<String> {
    let excluded: Vec<&String> = config
        .exclude_dir_names
        .iter()
        .filter(|name| DEFAULT_EXCLUDE.contains(&&***name))
        .collect();
    let mut files = Vec::new();
    let mut folders = vec![String::new()];
    while let Some(folder) = folders.pop() {
        let entries = config.root.join(&folder).read_dir();
        for entry in entries.into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = format!("{folder}{name}");
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                files.push(path);
            } else if !excluded.contains(&&name) {
                folders.push(path + "/");
            }
        }
    }
    files
}
