//! Which files of a commit an index of it needs. The others are written empty,
//! because an import of a picture has to lead to a file too.

use std::path::{Path, PathBuf};

use codemap_modules::{Moved, Tsconfig, is_read_by_name, tsconfigs_behind};
use codemap_project::config::{self, UserConfig};
use codemap_project::{Refusal, paths, pick_files};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::commit::{Commit, CommitFile, FileKind, Written, write_empty_files};
use crate::links::{self, Link};

pub(super) struct BaseFiles<'a> {
    commit: &'a Commit,
    /// Below the top of the repository, `""` for the top itself.
    project: &'a str,
    folder: &'a Path,
    user: &'a UserConfig,
    by_path: FxHashMap<&'a str, &'a CommitFile>,
    /// Those with their contents.
    whole: Vec<&'a CommitFile>,
    /// Those that the system doesn't allow to write.
    forbidden: Vec<&'a CommitFile>,
    links: Vec<Link>,
}

impl<'a> BaseFiles<'a> {
    pub(super) fn new(
        commit: &'a Commit,
        project: &'a str,
        folder: &'a Path,
        user: &'a UserConfig,
    ) -> Self {
        let by_path = commit.files.iter().map(|file| (&*file.path, file)).collect();
        Self {
            commit,
            project,
            folder,
            user,
            by_path,
            whole: Vec::new(),
            forbidden: Vec::new(),
            links: Vec::new(),
        }
    }

    /// With `all`, every file of the project has its contents.
    pub(super) fn write_known(&mut self, all: bool) -> Result<(), Refusal> {
        let own = self.commit.below(self.project);
        let picked = if all {
            vec![true; own.len()]
        } else {
            let paths: Vec<&str> = own.iter().map(|(path, _)| *path).collect();
            pick_files(self.user, &paths)
        };
        let mut whole: Vec<&CommitFile> = Vec::new();
        let mut empty = Vec::new();
        for ((_, file), is_picked) in own.into_iter().zip(picked) {
            if is_picked || file.kind != FileKind::File || is_read_by_name(name_of(&file.path)) {
                whole.push(file);
            } else {
                empty.push(&*file.path);
            }
        }
        let is_own = |path: &str| paths::is_below(self.project, path);
        whole.extend(
            self.commit
                .files
                .iter()
                .filter(|file| is_read_by_name(name_of(&file.path)) && !is_own(&file.path)),
        );
        self.write(whole)?;
        let forbidden =
            write_empty_files(self.folder, &empty).map_err(|error| Refusal(error.to_string()))?;
        self.forbidden.extend(forbidden.iter().map(|path| self.by_path[path]));
        Ok(())
    }

    /// Files with any name can be a tsconfig that another one extends, and what
    /// a link leads to. The links are made here.
    pub(super) fn write_named_by_others(&mut self, moved: &[Moved]) -> Result<(), Refusal> {
        loop {
            links::make(&mut self.links, self.folder).map_err(|error| {
                Refusal(format!("cannot make the links of the commit ({error})."))
            })?;
            let known: FxHashSet<&str> = self.whole.iter().map(|file| &*file.path).collect();
            let named = self.tsconfigs(moved).into_iter().chain(self.link_targets());
            let unread: FxHashMap<&str, &CommitFile> = named
                .filter_map(|path| self.by_path.get(&*path).copied())
                .filter(|file| !known.contains(&*file.path))
                .map(|file| (&*file.path, file))
                .collect();
            if unread.is_empty() {
                return Ok(());
            }
            self.write(unread.into_values().collect())?;
        }
    }

    /// From the project, so one above it starts with `../`.
    pub(super) fn forbidden_paths(&self) -> Vec<String> {
        let mut paths: Vec<String> = self
            .forbidden
            .iter()
            .map(|file| paths::way(Path::new(self.project), Path::new(&file.path)))
            .collect();
        paths.sort_unstable();
        paths
    }

    fn write(&mut self, files: Vec<&'a CommitFile>) -> Result<(), Refusal> {
        let Written { forbidden, links } = self.commit.write(&files, self.folder)?;
        self.forbidden.extend(forbidden);
        self.links.extend(links);
        self.whole.extend(files);
        Ok(())
    }

    fn tsconfigs(&self, moved: &[Moved]) -> Vec<String> {
        let root = paths::canonical(self.folder);
        let nearest: Vec<PathBuf> = self
            .whole
            .iter()
            .filter(|file| name_of(&file.path) == "tsconfig.json")
            .map(|file| root.join(&file.path))
            .collect();
        let setting = match self.user.tsconfig_in(&root.join(self.project)) {
            config::Tsconfig::Nearest => Tsconfig::Nearest,
            config::Tsconfig::One(path) => Tsconfig::File(path),
            config::Tsconfig::Off => Tsconfig::None,
        };
        let inputs = tsconfigs_behind(&setting, nearest, moved);
        inputs.iter().filter_map(|path| paths::below(&root, path)).collect()
    }

    fn link_targets(&self) -> Vec<String> {
        self.links.iter().filter_map(|link| link.target_in(self.folder)).collect()
    }
}

fn name_of(path: &str) -> &str {
    path.rsplit_once('/').map_or(path, |(_, name)| name)
}
