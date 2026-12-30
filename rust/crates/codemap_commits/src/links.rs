//! The symbolic links of a commit. They can lead anywhere, so Git never makes
//! them. Those that lead to something in the same copy are made here, after the
//! files are written.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use codemap_project::{Refusal, paths};

use crate::commit::{CommitFile, FolderMaker, is_forbidden};
use crate::git::{Given, cannot_start, run};

#[derive(Debug)]
pub(crate) struct Link {
    /// From the top of the repository.
    pub(crate) path: String,
    target: PathBuf,
    /// Not if it leads out of the copy, or to nothing.
    pub(crate) is_made: bool,
}

/// Where these links of a commit lead. Nothing if Git can't say it.
pub(crate) fn read(top: &Path, links: &[&CommitFile]) -> Result<Option<Vec<Link>>, Refusal> {
    let input: Vec<u8> = links.iter().flat_map(|link| [link.object(), b"\n"].concat()).collect();
    let given = Given { input: &input, ..Given::default() };
    let answer = run(top, &["cat-file", "--batch"], given).map_err(|error| cannot_start(&error))?;
    let mut rest = &*answer.stdout;
    Ok(links
        .iter()
        .map(|link| {
            let target = path_of(next_object(&mut rest)?);
            Some(Link { path: link.path.clone(), target, is_made: false })
        })
        .collect())
}

/// `<name> blob <size>`, a line break, the content, and another one.
fn next_object<'a>(answer: &mut &'a [u8]) -> Option<&'a [u8]> {
    let (head, rest) = answer.split_at(answer.iter().position(|byte| *byte == b'\n')?);
    let size = str::from_utf8(head).ok()?.rsplit(' ').next()?.parse().ok()?;
    let (content, rest) = rest[1..].split_at_checked(size)?;
    *answer = rest.get(1..)?;
    Some(content)
}

/// Makes the links that can be made by now. `top` is the top of the copy.
pub(crate) fn make(links: &mut [Link], top: &Path) -> io::Result<()> {
    let top = paths::canonical(top);
    let mut folders = FolderMaker::default();
    // Git makes a folder also if it only has links. What can't be made here has
    // a reason below.
    for link in &*links {
        drop(folders.make_for(&top, &link.path));
    }
    // A link can lead to another one.
    loop {
        let mut has_new = false;
        for link in links.iter_mut().filter(|link| !link.is_made) {
            link.is_made = link.make(&top, &mut folders)?;
            has_new |= link.is_made;
        }
        if !has_new {
            return Ok(());
        }
    }
}

impl Link {
    /// Where it leads, by the names alone.
    pub(crate) fn target_in(&self, top: &Path) -> Option<String> {
        let place = top.join(&self.path);
        paths::below(top, &paths::resolve(place.parent()?, &self.target))
    }

    fn make(&self, top: &Path, folders: &mut FolderMaker) -> io::Result<bool> {
        match self.try_make(top, folders) {
            // Nothing is indexed through a link, so nobody has to know.
            Err(error) if is_forbidden(&error) => Ok(false),
            made => made,
        }
    }

    fn try_make(&self, top: &Path, folders: &mut FolderMaker) -> io::Result<bool> {
        let place = top.join(&self.path);
        // Another file has this place on a disk that ignores case.
        if !folders.make_for(top, &self.path)? || fs::symlink_metadata(&place).is_ok() {
            return Ok(false);
        }
        let folder = place.parent().unwrap_or(top);
        let real = dunce::canonicalize(folder.join(&self.target));
        let Some(real) = real.ok().filter(|real| real.starts_with(top)) else { return Ok(false) };
        make_link(&self.target, &place, &real)?;
        Ok(true)
    }
}

#[cfg(unix)]
fn path_of(target: &[u8]) -> PathBuf {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::OsStr::from_bytes(target).into()
}

/// On Windows, a link with `/` in it leads nowhere. Git changes it too.
#[cfg(not(unix))]
fn path_of(target: &[u8]) -> PathBuf {
    String::from_utf8_lossy(target).replace('/', "\\").into()
}

#[cfg(unix)]
fn make_link(target: &Path, place: &Path, _: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, place)
}

#[cfg(windows)]
fn make_link(target: &Path, place: &Path, real: &Path) -> io::Result<()> {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    if real.is_dir() { symlink_dir(target, place) } else { symlink_file(target, place) }
}
