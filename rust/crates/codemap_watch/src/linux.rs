//! Linux reports only what is directly inside a folder, and allows a user a
//! certain number of watched folders. So those that Git ignores are left out.

use std::ffi::OsStr;
use std::fs;
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;

use rustc_hash::FxHashMap;
use rustix::fs::inotify::{self, CreateFlags, ReadFlags, Reader, WatchFlags};
use rustix::io::Errno;

use crate::Bell;
use crate::places::Places;

/// A file counts once it is written, not with every line that is added.
const CHANGES: WatchFlags = WatchFlags::CREATE
    .union(WatchFlags::CLOSE_WRITE)
    .union(WatchFlags::DELETE)
    .union(WatchFlags::MOVED_FROM)
    .union(WatchFlags::MOVED_TO)
    .union(WatchFlags::ONLYDIR)
    .union(WatchFlags::DONT_FOLLOW);

/// More folders than this at once are cheaper to ask about as a whole.
const MOST_NAMED: usize = 200;

pub(crate) fn watch(places: Arc<Places>, bell: Arc<Bell>) -> Result<(), String> {
    let system = inotify::init(CreateFlags::CLOEXEC).map_err(explain)?;
    let mut folders = Folders { system, paths: FxHashMap::default(), places };
    folders.add_all().map_err(explain)?;
    thread::Builder::new()
        .name("codemap-watch".to_owned())
        .spawn(move || {
            let error = folders.follow(&bell);
            // Gives the watched folders back to the system.
            drop(folders);
            bell.fail(explain(error));
        })
        .map(drop)
        .map_err(|error| error.to_string())
}

fn explain(error: Errno) -> String {
    match error {
        Errno::NOSPC => "Linux allows no more watched folders. The setting fs.inotify.max_user_watches raises the limit".to_owned(),
        Errno::MFILE => "Linux allows no more watchers. The setting fs.inotify.max_user_instances raises the limit".to_owned(),
        error => error.to_string(),
    }
}

struct Folders {
    system: OwnedFd,
    /// By the number that the system gives them.
    paths: FxHashMap<i32, PathBuf>,
    places: Arc<Places>,
}

impl Folders {
    fn add_all(&mut self) -> Result<(), Errno> {
        let root = self.places.root.clone();
        self.add_trees(vec![root])?;
        let beside: Vec<_> = self.places.beside().collect();
        beside.iter().try_for_each(|folder| self.add(folder).map(drop))
    }

    /// With all that is inside. Each folder is watched before it is read, so
    /// nothing gets lost in between.
    fn add_trees(&mut self, mut left: Vec<PathBuf>) -> Result<(), Errno> {
        left.retain(|folder| !self.places.is_noise(folder));
        if left.is_empty() {
            return Ok(());
        }
        let named = if left.len() > MOST_NAMED { &[] } else { &*left };
        let ignored = self.places.ask_what_is_ignored(named);
        while let Some(folder) = left.pop() {
            if self.places.is_noise(&folder) || ignored.contains(&folder) || !self.add(&folder)? {
                continue;
            }
            let Ok(entries) = fs::read_dir(&folder) else { continue };
            let entries = entries.flatten();
            let inside = entries.filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()));
            left.extend(inside.map(|entry| entry.path()));
        }
        Ok(())
    }

    /// Whether there is such a folder that codemap may read.
    fn add(&mut self, folder: &Path) -> Result<bool, Errno> {
        match inotify::add_watch(&self.system, folder, CHANGES) {
            Ok(number) => {
                self.paths.insert(number, folder.to_owned());
                Ok(true)
            }
            Err(error @ (Errno::NOSPC | Errno::NOMEM)) => Err(error),
            Err(_) => Ok(false),
        }
    }

    /// Comes back when it can't go on.
    fn follow(&mut self, bell: &Bell) -> Errno {
        let mut buffer = vec![MaybeUninit::uninit(); 64 * 1024];
        loop {
            let news = match self.read(&mut buffer) {
                Ok(news) => news,
                Err(Errno::INTR) => continue,
                Err(error) => return error,
            };
            news.changed.iter().for_each(|path| bell.ring(path));
            let added = if news.is_incomplete || news.has_new_rules {
                self.add_all()
            } else {
                self.add_trees(news.folders.clone())
            };
            if let Err(error) = added {
                return error;
            }
            // Not before they are watched: whoever looks now sees what was
            // written into them meanwhile.
            let folders = news.folders.iter().filter(|folder| self.places.matters(folder));
            folders.for_each(|folder| bell.ring(folder));
            if news.is_incomplete {
                bell.ring_for_all();
            }
        }
    }

    /// Waits for the next events.
    fn read(&mut self, buffer: &mut [MaybeUninit<u8>]) -> Result<News, Errno> {
        let mut news = News::default();
        let mut events = Reader::new(self.system.as_fd(), buffer);
        loop {
            let event = events.next()?;
            let kind = event.events();
            if kind.contains(ReadFlags::QUEUE_OVERFLOW) {
                news.is_incomplete = true;
            } else if kind.contains(ReadFlags::IGNORED) {
                self.paths.remove(&event.wd());
            } else if let Some(folder) = self.paths.get(&event.wd())
                && let Some(name) = event.file_name()
            {
                let path = folder.join(OsStr::from_bytes(name.to_bytes()));
                if !kind.contains(ReadFlags::ISDIR) {
                    news.has_new_rules |= name.to_bytes() == b".gitignore";
                    if self.places.matters(&path) {
                        news.changed.push(path);
                    }
                } else if kind.intersects(ReadFlags::CREATE | ReadFlags::MOVED_TO) {
                    news.folders.push(path);
                } else {
                    if kind.contains(ReadFlags::MOVED_FROM) {
                        // It is still watched, under a name that is wrong now.
                        self.paths.retain(|_, known| !known.starts_with(&path));
                    }
                    if self.places.matters(&path) {
                        news.changed.push(path);
                    }
                }
            }
            if events.is_buffer_empty() {
                return Ok(news);
            }
        }
    }
}

#[derive(Default)]
struct News {
    changed: Vec<PathBuf>,
    /// Folders that are new here.
    folders: Vec<PathBuf>,
    /// Another list of what Git ignores.
    has_new_rules: bool,
    /// The system had more to say than it could hold.
    is_incomplete: bool,
}
