//! Whether a path is one that may be written to. Nothing outside of the project
//! is, also not through a link, and nothing that belongs to Git.

use std::fs;
use std::path::{Component, Path};

use codemap_project::{git, paths};

use crate::answer::Reason;

pub(crate) struct Target {
    /// Below the real folder of the project, with all links followed.
    pub(crate) path: String,
    /// As the row has it, without `./` and `..`.
    pub(crate) written: String,
}

/// The project, as it is named and as it is on the disk.
pub(crate) struct Root<'a> {
    pub(crate) named: &'a Path,
    pub(crate) real: &'a Path,
}

impl Root<'_> {
    /// A path that is refused is given back as far as it could be read.
    pub(crate) fn find(&self, path: &str) -> Result<Target, (String, Reason)> {
        let refuse = |path: &str, reason| Err((path.to_owned(), reason));
        // Windows also has `C:a` and `\a`.
        let is_absolute = matches!(
            Path::new(path).components().next(),
            Some(Component::Prefix(_) | Component::RootDir)
        );
        let absolute = paths::resolve(self.named, path);
        let Some(written) = paths::below(self.named, &absolute).filter(|_| !is_absolute) else {
            return refuse(path, Reason::OutsideOfProject);
        };
        if is_in_git_folder(path) || is_in_git_folder(&written) {
            return refuse(path, Reason::GitMetadata);
        }
        if self.leaves_by_a_link(&written) {
            return refuse(&written, Reason::OutsideOfProject);
        }
        let Some(real) = paths::below(self.real, &paths::canonical(&absolute)) else {
            return refuse(&written, Reason::OutsideOfProject);
        };
        if is_in_git_folder(&real) {
            return refuse(&written, Reason::GitMetadata);
        }
        if self.is_elsewhere(&real) {
            return refuse(&written, Reason::OtherRepository);
        }
        match fs::symlink_metadata(&absolute) {
            Err(_) => refuse(&written, Reason::FileMissing),
            Ok(found) if found.is_symlink() => refuse(&written, Reason::Symlink),
            Ok(_) => Ok(Target { path: real, written }),
        }
    }

    /// The place of a new file, below the real folder of the project.
    pub(crate) fn find_new(&self, path: &str) -> Result<String, (String, Reason)> {
        let absolute = paths::resolve(self.named, path);
        let refuse = |reason| Err((path.to_owned(), reason));
        let Some(written) = paths::below(self.named, &absolute).filter(|it| !it.is_empty()) else {
            return refuse(Reason::OutsideOfProject);
        };
        let folder = written.rsplit_once('/').map_or("", |(folder, _)| folder);
        if self.leaves_by_a_link(folder) {
            return refuse(Reason::OutsideOfProject);
        }
        let name = absolute.file_name().unwrap_or_default();
        let real = paths::canonical(absolute.parent().unwrap_or(&absolute)).join(name);
        match paths::below(self.real, &real) {
            Some(real) if is_in_git_folder(&real) => refuse(Reason::GitMetadata),
            Some(real) if self.is_elsewhere(&real) => refuse(Reason::OtherRepository),
            Some(real) => Ok(real),
            None => refuse(Reason::OutsideOfProject),
        }
    }

    /// Whether the file is in a worktree, a submodule or a clone in the project. The
    /// index has none of its files, so nobody knows what an edit there does. Without
    /// a repository around them, one index has the files of several.
    fn is_elsewhere(&self, real: &str) -> bool {
        git::find_top(self.real).is_some() && git::other_checkout(self.real, real).is_some()
    }

    /// Also if a later link leads back, and if one leads nowhere.
    fn leaves_by_a_link(&self, path: &str) -> bool {
        let mut current = self.named.to_owned();
        for part in path.split('/') {
            current.push(part);
            match fs::symlink_metadata(&current) {
                Ok(found) if found.is_symlink() => match dunce::canonicalize(&current) {
                    Ok(real) if real.starts_with(self.real) => current = real,
                    _ => return true,
                },
                Ok(_) => {}
                Err(_) => return false,
            }
        }
        false
    }
}

fn is_in_git_folder(path: &str) -> bool {
    path.split(['/', '\\']).any(|part| part.eq_ignore_ascii_case(".git"))
}
