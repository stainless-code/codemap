//! The disk as it will be after a move that nobody has made yet.

use std::borrow::Cow;
use std::cell::RefCell;
use std::ffi::OsString;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use rustc_hash::{FxHashMap, FxHashSet};

thread_local! {
    static NOW: RefCell<Option<Arc<Planned>>> = const { RefCell::new(None) };
}

/// Links can lead in a circle.
const MOST_LINKS: usize = 40;

/// Files with new places. All paths are real ones: without a link on the way.
#[derive(Debug, Default)]
pub struct Planned {
    /// For each new file and folder, what is there today and stands for it.
    today: FxHashMap<PathBuf, PathBuf>,
    gone: FxHashSet<PathBuf>,
    new_names: FxHashMap<PathBuf, Vec<OsString>>,
    real_folders: Mutex<FxHashMap<PathBuf, Option<PathBuf>>>,
}

impl Planned {
    /// `emptied` are the folders that go with their last file.
    pub fn new(files: &[(PathBuf, PathBuf)], emptied: &[PathBuf]) -> Self {
        let mut planned = Self::default();
        planned.gone.extend(files.iter().map(|(from, _)| from.clone()));
        planned.gone.extend(emptied.iter().cloned());
        for (from, to) in files {
            planned.put(from, to);
        }
        planned
    }

    /// With one more file at `new`, for which the file `like` stands.
    pub fn with_file(like: &Path, new: &Path) -> Self {
        let mut planned = Self::default();
        planned.put(like, new);
        planned
    }

    fn put(&mut self, mut from: &Path, mut to: &Path) {
        while self.today.insert(to.to_owned(), from.to_owned()).is_none() {
            let (Some(folder), Some(name)) = (to.parent(), to.file_name()) else { break };
            self.new_names.entry(folder.to_owned()).or_default().push(name.to_owned());
            // A folder that only changes its case is there already, but as the old
            // one.
            let is_there = dunce::canonicalize(folder)
                .is_ok_and(|real| real == folder || !self.gone.contains(&real));
            if is_there && !self.gone.contains(folder) {
                break;
            }
            // Any folder stands for a new one.
            from = from.parent().unwrap_or(from);
            to = folder;
        }
    }

    /// Everything that `look` asks for on this thread is as after the move.
    pub fn look<T>(self: &Arc<Self>, look: impl FnOnce() -> T) -> T {
        struct Before(Option<Arc<Planned>>);
        impl Drop for Before {
            fn drop(&mut self) {
                NOW.set(self.0.take());
            }
        }
        let _before = Before(NOW.replace(Some(Arc::clone(self))));
        look()
    }

    fn is_gone(&self, path: &Path) -> bool {
        self.gone.contains(path) && !self.today.contains_key(path)
    }

    /// The place in the state after the move, with all links followed.
    fn real(&self, path: &Path) -> io::Result<PathBuf> {
        self.follow(path, 0)
    }

    fn follow(&self, path: &Path, links: usize) -> io::Result<PathBuf> {
        let (Some(folder), Some(name)) = (path.parent(), path.file_name()) else {
            return dunce::canonicalize(path);
        };
        let folder = self.real_folder(folder)?;
        let place = folder.join(name);
        if let Some(today) = self.today.get(&place) {
            // A link counts from its new folder.
            return match fs::read_link(today) {
                Ok(target) if links < MOST_LINKS => {
                    self.follow(&without_dots(&folder.join(target)), links + 1)
                }
                Ok(_) => Err(missing()),
                Err(_) => Ok(place),
            };
        }
        let real = dunce::canonicalize(&place)?;
        if self.is_gone(&real) { Err(missing()) } else { Ok(real) }
    }

    fn real_folder(&self, folder: &Path) -> io::Result<PathBuf> {
        let known = || self.real_folders.lock().unwrap_or_else(PoisonError::into_inner);
        let before = known().get(folder).cloned();
        if let Some(real) = before {
            return real.ok_or_else(missing);
        }
        let real = self.real(folder).ok();
        known().insert(folder.to_owned(), real.clone());
        real.ok_or_else(missing)
    }

    /// Where that is today.
    fn place(&self, path: &Path) -> io::Result<PathBuf> {
        let real = self.real(path)?;
        Ok(self.today.get(&real).cloned().unwrap_or(real))
    }

    /// The same, but a link stays a link.
    fn own_place(&self, path: &Path) -> io::Result<PathBuf> {
        let (Some(folder), Some(name)) = (path.parent(), path.file_name()) else {
            return Ok(path.to_owned());
        };
        let place = self.real_folder(folder)?.join(name);
        if let Some(today) = self.today.get(&place) {
            return Ok(today.clone());
        }
        let is_link = fs::symlink_metadata(&place)?.is_symlink();
        if is_link { Ok(place) } else { self.place(path) }
    }

    fn names(&self, folder: &Path) -> io::Result<Vec<OsString>> {
        let real = self.real(folder)?;
        let new = self.new_names.get(&real).into_iter().flatten().cloned();
        if self.today.contains_key(&real) {
            return Ok(new.collect());
        }
        let there = fs::read_dir(&real)?.flatten().map(|entry| entry.file_name());
        let there = there.filter(|name| !self.gone.contains(&real.join(name)));
        let mut names: Vec<OsString> = there.collect();
        names.extend(new);
        names.sort_unstable();
        names.dedup();
        Ok(names)
    }
}

fn without_dots(path: &Path) -> PathBuf {
    let mut plain = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                plain.pop();
            }
            part => plain.push(part),
        }
    }
    plain
}

fn missing() -> io::Error {
    ErrorKind::NotFound.into()
}

pub(crate) fn planned_here() -> Option<Arc<Planned>> {
    NOW.with_borrow(Option::clone)
}

/// Whether [`Planned::look`] is running on this thread.
pub fn is_planned() -> bool {
    NOW.with_borrow(Option::is_some)
}

/// Where the disk has what will be at `path`.
pub(crate) fn at(path: &Path) -> io::Result<Cow<'_, Path>> {
    planned_here().map_or_else(|| Ok(path.into()), |planned| planned.place(path).map(Into::into))
}

/// The same for a link itself.
pub(crate) fn at_itself(path: &Path) -> io::Result<Cow<'_, Path>> {
    planned_here()
        .map_or_else(|| Ok(path.into()), |planned| planned.own_place(path).map(Into::into))
}

pub(crate) fn real(path: &Path) -> io::Result<PathBuf> {
    planned_here().map_or_else(|| dunce::canonicalize(path), |planned| planned.real(path))
}

/// Nothing if no move is planned.
pub(crate) fn names(folder: &Path) -> Option<io::Result<Vec<OsString>>> {
    planned_here().map(|planned| planned.names(folder))
}

#[cfg(test)]
#[path = "../../../tasks/link.rs"]
mod link;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Kind, canonicalize, entries, exists, is_dir, is_file, own_kind, read_to_string};

    fn project(files: &[&str]) -> (tempfile::TempDir, PathBuf) {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        for file in files {
            fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
            fs::write(root.join(file), file).unwrap();
        }
        (folder, root)
    }

    fn names_in(folder: &Path) -> Vec<String> {
        let mut names: Vec<_> = entries(folder).into_iter().map(|(name, _)| name).collect();
        names.sort();
        names
    }

    #[test]
    fn a_file_counts_at_its_new_place_alone() {
        let (_folder, root) = project(&["src/a.ts", "src/b.ts"]);
        let (old, new) = (root.join("src/a.ts"), root.join("lib/deep/c.ts"));
        let planned = Arc::new(Planned::new(&[(old.clone(), new.clone())], &[]));
        planned.look(|| {
            assert!(!exists(&old) && is_file(&new) && is_dir(&root.join("lib")));
            assert_eq!(read_to_string(&new).unwrap(), "src/a.ts");
            assert_eq!(canonicalize(&new).unwrap(), new);
            assert_eq!(names_in(&root), ["lib", "src"]);
            assert_eq!(names_in(&root.join("src")), ["b.ts"]);
            assert_eq!(entries(&root.join("lib")), [("deep".to_owned(), Kind::Folder)]);
            assert_eq!(entries(&root.join("lib/deep")), [("c.ts".to_owned(), Kind::File)]);
        });
        assert!(is_file(&old) && !exists(&new));
    }

    #[test]
    fn a_folder_goes_with_its_last_file() {
        let (_folder, root) = project(&["old/a.ts", "old/in/b.ts"]);
        let place = |path: &str| root.join(path);
        let files = [("old/a.ts", "new/a.ts"), ("old/in/b.ts", "new/in/b.ts")]
            .map(|(from, to)| (place(from), place(to)));
        let planned = Arc::new(Planned::new(&files, &[place("old/in"), place("old")]));
        planned.look(|| {
            assert!(!exists(&place("old")) && !exists(&place("old/in")));
            assert_eq!(names_in(&root), ["new"]);
            assert_eq!(names_in(&place("new")), ["a.ts", "in"]);
        });
    }

    #[test]
    fn a_new_file_leaves_the_others_where_they_are() {
        let (_folder, root) = project(&["src/a.ts"]);
        let (old, new) = (root.join("src/a.ts"), root.join("lib/b.ts"));
        Arc::new(Planned::with_file(&old, &new)).look(|| {
            assert!(is_file(&old) && is_file(&new));
            assert_eq!(names_in(&root), ["lib", "src"]);
        });
    }

    #[test]
    fn a_name_that_only_changes_its_case_is_another_one() {
        let (_folder, root) = project(&["Lib/A.ts"]);
        let place = |path: &str| root.join(path);
        let planned = Planned::new(&[(place("Lib/A.ts"), place("lib/a.ts"))], &[place("Lib")]);
        Arc::new(planned).look(|| {
            assert!(is_file(&place("lib/a.ts")));
            assert!(!exists(&place("Lib/A.ts")) && !exists(&place("lib/A.ts")));
            assert_eq!(names_in(&root), ["lib"]);
            assert_eq!(names_in(&place("lib")), ["a.ts"]);
        });
    }

    #[test]
    fn a_link_that_moves_counts_from_its_new_folder() {
        let (_folder, root) = project(&["old/a.ts", "old/in/x", "far.ts"]);
        let place = |path: &str| root.join(path);
        link::link("../a.ts", &place("old/in/near.ts")).unwrap();
        link::link("../../far.ts", &place("old/in/far.ts")).unwrap();
        link::link("round.ts", &place("old/in/round.ts")).unwrap();
        let names = ["a.ts", "in/x", "in/near.ts", "in/far.ts", "in/round.ts"];
        let files = names.map(|name| (place("old").join(name), place("lib/new").join(name)));
        let planned = Planned::new(&files, &[place("old/in"), place("old")]);
        Arc::new(planned).look(|| {
            let real = |name: &str| canonicalize(&place("lib/new/in").join(name)).ok();
            assert_eq!(real("near.ts"), Some(place("lib/new/a.ts")));
            assert_eq!((real("far.ts"), real("round.ts")), (None, None));
            assert_eq!(own_kind(&place("lib/new/in/far.ts")).unwrap(), Kind::Link);
        });
    }

    #[test]
    fn a_link_leads_to_what_will_be_there() {
        let (_folder, root) = project(&["lib/a.ts", "node_modules/x/y"]);
        let place = |path: &str| root.join(path);
        link::link(place("lib"), &place("node_modules/lib")).unwrap();
        let planned = Planned::new(&[(place("lib/a.ts"), place("lib/b.ts"))], &[]);
        Arc::new(planned).look(|| {
            assert_eq!(canonicalize(&place("node_modules/lib/b.ts")).unwrap(), place("lib/b.ts"));
            assert!(!exists(&place("node_modules/lib/a.ts")));
        });
    }
}
