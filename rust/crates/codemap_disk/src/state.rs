//! Whether everything that somebody looked at is still the same.

use std::cmp;
use std::ffi::OsStr;
use std::fs::{self, File, Metadata};
use std::io;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::threads::{map_quick, sort};
use crate::{Note, Notes, Was, note_as};

/// What changes whenever a file changes, or a name in a folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct State {
    /// The disk and the number of the file on it.
    #[cfg(unix)]
    file: (u64, u64),
    size: u64,
    /// In nanoseconds since 1970.
    modified: i128,
    /// People can set the time above, but not this one.
    #[cfg(unix)]
    changed: i128,
    pub(crate) is_folder: bool,
}

const NANOSECONDS: i128 = 1_000_000_000;

/// The number of the null device.
#[cfg(unix)]
static NULL: LazyLock<Option<u64>> = LazyLock::new(|| {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let found = fs::metadata("/dev/null").ok()?;
    found.file_type().is_char_device().then(|| found.rdev())
});

impl State {
    #[cfg(unix)]
    fn of(found: &Metadata) -> Self {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        let kind = found.file_type();
        if kind.is_char_device() || kind.is_block_device() {
            let is_null = kind.is_char_device() && *NULL == Some(found.rdev());
            // The null device is always empty, and its times change whenever any program
            // writes to it. What comes out of another one, no time tells.
            let time = if is_null { 0 } else { i128::MAX };
            let file = (found.dev(), found.rdev());
            return Self { file, size: 0, modified: time, changed: time, is_folder: false };
        }
        let time = |seconds: i64, rest: i64| i128::from(seconds) * NANOSECONDS + i128::from(rest);
        Self {
            file: (found.dev(), found.ino()),
            size: found.size(),
            modified: time(found.mtime(), found.mtime_nsec()),
            changed: time(found.ctime(), found.ctime_nsec()),
            is_folder: found.is_dir(),
        }
    }

    /// Windows has the other two as well, but Rust doesn't tell them yet.
    #[cfg(not(unix))]
    fn of(found: &Metadata) -> Self {
        let modified = found.modified().ok();
        let modified = modified.and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
        Self {
            size: found.len(),
            modified: modified
                .map_or(i128::MAX, |since| i128::try_from(since.as_nanos()).unwrap_or(i128::MAX)),
            is_folder: found.is_dir(),
        }
    }

    fn newest(self) -> i128 {
        #[cfg(unix)]
        return self.modified.max(self.changed);
        #[cfg(not(unix))]
        return self.modified;
    }

    /// Nothing for a link, where what it leads to counts as well.
    pub(crate) fn to_keep(found: &Metadata) -> Option<Self> {
        (!found.is_symlink()).then(|| Self::of(found))
    }

    /// All but the last field, for a file. Nothing for a time that is centuries away.
    pub(crate) fn numbers(self) -> Option<Vec<i64>> {
        #[cfg(unix)]
        let file = [self.file.0.cast_signed(), self.file.1.cast_signed()];
        #[cfg(not(unix))]
        let file = [];
        #[cfg(unix)]
        let times = [self.modified, self.changed];
        #[cfg(not(unix))]
        let times = [self.modified];
        let mut numbers = file.to_vec();
        numbers.push(self.size.cast_signed());
        for time in times {
            numbers.push(i64::try_from(time).ok()?);
        }
        Some(numbers)
    }

    pub(crate) fn from_numbers(
        mut next: impl FnMut() -> Option<i64>,
        is_folder: bool,
    ) -> Option<Self> {
        Some(Self {
            #[cfg(unix)]
            file: (next()?.cast_unsigned(), next()?.cast_unsigned()),
            size: next()?.cast_unsigned(),
            modified: next()?.into(),
            #[cfg(unix)]
            changed: next()?.into(),
            is_folder,
        })
    }

    /// Without what changes together with the names in a folder.
    fn without_names(self) -> Self {
        if !self.is_folder {
            return self;
        }
        #[cfg(unix)]
        return Self { size: 0, modified: 0, changed: 0, ..self };
        #[cfg(not(unix))]
        return Self { size: 0, modified: 0, ..self };
    }
}

/// A path, and behind a link also what it leads to. Nothing for what is missing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Place {
    pub(crate) own: Option<State>,
    pub(crate) target: Option<State>,
    pub(crate) has_names: bool,
}

impl Place {
    /// `has_names` says whether the names in it count if it is a folder.
    fn now(path: &Path, has_names: bool) -> Self {
        let state = |found: &Metadata| {
            let state = State::of(found);
            if has_names { state } else { state.without_names() }
        };
        let found = fs::symlink_metadata(path).ok();
        let is_link = found.as_ref().is_some_and(Metadata::is_symlink);
        let target = if is_link { fs::metadata(path).ok() } else { None };
        Self { own: found.as_ref().map(state), target: target.as_ref().map(state), has_names }
    }

    fn is_folder(&self) -> bool {
        self.target.or(self.own).is_some_and(|state| state.is_folder)
    }
}

/// What the clock of a disk showed. Disks have their own: one on a network runs
/// differently, and many show no more than every hundredth of a second.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct Clock(State);

/// How far the clock of another disk may be off.
const TOLERANCE: i128 = 120 * NANOSECONDS;

impl Clock {
    /// Writes a file that is gone again afterwards.
    pub fn read(file: &Path) -> io::Result<Self> {
        let read = File::create(file).and_then(|file| file.metadata());
        drop(fs::remove_file(file));
        read.map(|found| Self(State::of(&found)))
    }

    /// Whether the state is older than this. A later change then gives it another
    /// time, even on a disk with a slow clock.
    #[cfg(unix)]
    fn is_after(&self, state: &State) -> bool {
        let tolerance = if state.file.0 == self.0.file.0 { 0 } else { TOLERANCE };
        state.changed.max(state.modified) < self.0.changed - tolerance
    }

    /// Nobody knows which disk it is.
    #[cfg(not(unix))]
    fn is_after(&self, state: &State) -> bool {
        state.modified < self.0.modified - TOLERANCE
    }
}

/// Everything that a look depended on, as it was then.
#[derive(Debug)]
pub struct Remembered {
    /// By path.
    pub(crate) places: Vec<(Box<Path>, Place)>,
    pub(crate) has_left_out: bool,
}

impl Remembered {
    /// Nothing if something changed after the clock was read, or could have. Then
    /// nobody knows what the look has seen of it.
    pub fn of(notes: Notes, clock: Clock) -> Option<Self> {
        if notes.is_doubtful {
            return None;
        }
        let is_old = |state: &State| clock.is_after(state);
        let is_still = |folder: &PathBuf| {
            let place = Place::now(folder, true);
            place.own.is_some_and(|own| clock.is_after(&own))
                && place.target.is_none_or(|target| clock.is_after(&target))
        };
        if !notes.still.iter().all(is_still) {
            return None;
        }
        let has_left_out = notes.has_left_out;
        let mut notes: Vec<(PathBuf, Note)> = notes.paths.into_iter().collect();
        sort(&mut notes, |(a, _), (b, _)| in_order(a, b));
        let places = map_quick(&notes, |(path, Note { was, state })| {
            let known = state.filter(|_| *was == Was::There);
            let place = match known {
                Some(state) => Place { own: Some(state), target: None, has_names: true },
                None => Place::now(path, *was != Was::Folder),
            };
            let is_sure = match (was, &place.own) {
                (Was::Folder, _) if !place.is_folder() => false,
                (Was::There | Was::Folder, Some(own)) => {
                    is_old(own) && place.target.as_ref().is_none_or(is_old)
                }
                // The look has seen the same.
                (Was::Missing, None) => true,
                _ => false,
            };
            is_sure.then_some(place)
        });
        let places = notes.into_iter().zip(places);
        let places = places.map(|((path, _), place)| Some((path.into_boxed_path(), place?)));
        Some(Self { places: places.collect::<Option<_>>()?, has_left_out })
    }

    /// Looks at everything again, but reads nothing, and only until something differs.
    pub fn is_same(&self) -> bool {
        /// So many at first, because people edit the same files again and again.
        const NEWEST: usize = 256;
        let is_same = AtomicBool::new(true);
        let mut places: Vec<&(Box<Path>, Place)> = self.places.iter().collect();
        if places.len() > NEWEST {
            let age = |(_, place): &&(_, Place)| cmp::Reverse(place.own.map(State::newest));
            places.select_nth_unstable_by_key(NEWEST, age);
        }
        map_quick(&places, |(path, place)| {
            if is_same.load(Ordering::Relaxed) && Place::now(path, place.has_names) != *place {
                is_same.store(false, Ordering::Relaxed);
            }
        });
        is_same.into_inner()
    }

    /// As [`Self::is_same`]. Gives every path that isn't as it was.
    pub fn changed(&self) -> Vec<&Path> {
        let are_same =
            map_quick(&self.places, |(path, place)| Place::now(path, place.has_names) == *place);
        let places = self.places.iter().zip(are_same);
        places.filter(|(_, is_same)| !is_same).map(|((path, _), _)| &**path).collect()
    }

    /// Whether these are as they were. Not if nobody has looked at one.
    pub fn are_same(&self, paths: &[PathBuf]) -> bool {
        paths.iter().all(|path| {
            self.find(path).is_some_and(|place| Place::now(path, place.has_names) == *place)
        })
    }

    fn find(&self, path: &Path) -> Option<&Place> {
        let found = self.places.binary_search_by(|(other, _)| in_order(other, path));
        found.ok().map(|at| &self.places[at].1)
    }

    /// The folders whose names somebody has read, each with the folders in it that are
    /// here as well.
    pub fn folders(&self) -> Folders<'_> {
        let is_folder = |place: &Place| place.has_names && place.is_folder();
        let mut folders: FxHashMap<&Path, (&Place, Vec<&OsStr>)> = FxHashMap::default();
        for (path, place) in self.places.iter().filter(|(_, place)| is_folder(place)) {
            // The ones above come first.
            if let Some((above, name)) = path.parent().zip(path.file_name())
                && let Some((_, inside)) = folders.get_mut(above)
            {
                inside.push(name);
            }
            folders.insert(path, (place, Vec::new()));
        }
        Folders { folders, all: self }
    }

    /// Whether there are files that can come and go without anybody noticing here.
    pub const fn has_left_out(&self) -> bool {
        self.has_left_out
    }

    pub fn len(&self) -> usize {
        self.places.len()
    }

    pub fn is_empty(&self) -> bool {
        self.places.is_empty()
    }
}

/// As texts, which is much faster than by folders. One above still comes first.
fn in_order(a: &Path, b: &Path) -> cmp::Ordering {
    a.as_os_str().cmp(b.as_os_str())
}

/// See [`Remembered::folders`].
#[derive(Debug)]
pub struct Folders<'a> {
    folders: FxHashMap<&'a Path, (&'a Place, Vec<&'a OsStr>)>,
    all: &'a Remembered,
}

impl Folders<'_> {
    /// The folders in one that is as it was, which is noted as if somebody had read it.
    /// Nothing if it has changed, or if nobody knows it.
    pub fn inside(&self, folder: &Path) -> Option<&[&OsStr]> {
        let (place, inside) = self.folders.get(folder)?;
        if Place::now(folder, true) != **place {
            return None;
        }
        note_as(folder, Ok(()), |()| Note { was: Was::There, state: place.known() }).ok()?;
        Some(inside)
    }

    /// Whether something was there, if somebody has asked.
    pub fn has(&self, path: &Path) -> bool {
        self.all.find(path).is_some_and(|place| place.own.is_some())
    }
}

impl Place {
    /// Nothing for a link.
    fn known(&self) -> Option<State> {
        self.own.filter(|_| self.target.is_none())
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use std::thread;
    use std::time::{Duration, SystemTime};

    use super::*;
    use crate::{canonicalize, exists, is_dir, metadata, noting, read, read_dir};

    struct Project(tempfile::TempDir);

    impl Project {
        /// With two files and a link to one outside. All of it is old enough.
        fn new() -> Self {
            let project = Self(tempfile::tempdir().unwrap());
            fs::create_dir_all(project.at("in/deep")).unwrap();
            fs::create_dir_all(project.at("out")).unwrap();
            fs::create_dir_all(project.at("own")).unwrap();
            for file in ["in/a", "in/deep/b", "out/c", "out/d"] {
                project.write(file, "1");
            }
            std::os::unix::fs::symlink(project.at("out/c"), project.at("in/link")).unwrap();
            project
        }

        fn at(&self, path: &str) -> PathBuf {
            self.0.path().join(path)
        }

        fn write(&self, path: &str, text: &str) {
            fs::write(self.at(path), text).unwrap();
        }

        fn look(&self) -> Option<Remembered> {
            let clock = Clock::read(&self.at("own/clock")).unwrap();
            let ((), notes) = noting(|| {
                for file in ["in/a", "in/deep/b", "in/link"] {
                    read(&self.at(file)).unwrap();
                }
                for folder in ["in", "in/deep"] {
                    read_dir(&self.at(folder)).unwrap();
                }
                assert!(!exists(&self.at("in/nothing")) && !exists(&self.at("none/at/all")));
            });
            Remembered::of(notes, clock)
        }

        /// The first look can be too early after the last change.
        fn remembered(&self) -> Remembered {
            let mut looks = std::iter::repeat_with(|| {
                thread::sleep(Duration::from_millis(5));
                self.look()
            });
            looks.by_ref().take(400).flatten().next().expect("nothing changes")
        }
    }

    #[test]
    fn every_change_is_noticed() {
        let project = Project::new();
        let remembered = project.remembered();
        project.write("in/a", "4");
        assert_eq!(remembered.changed(), [project.at("in/a")]);
        let at = |path| project.at(path);
        let changes: [(&str, &dyn Fn()); 13] = [
            ("another content", &|| project.write("in/a", "2")),
            ("the same content", &|| project.write("in/a", "2")),
            ("more at the end", &|| project.write("in/deep/b", "12")),
            ("a new file", &|| project.write("in/deep/new", "")),
            ("a new name", &|| fs::rename(at("in/deep/new"), at("in/deep/newer")).unwrap()),
            ("a file is gone", &|| fs::remove_file(at("in/deep/newer")).unwrap()),
            ("a file takes the place of another", &|| {
                project.write("out/next", "2");
                fs::rename(at("out/next"), at("in/a")).unwrap();
            }),
            ("other rights", &|| {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(at("in/a"), fs::Permissions::from_mode(0o600)).unwrap();
            }),
            ("what a link leads to", &|| project.write("out/c", "2")),
            ("a link leads elsewhere", &|| {
                fs::remove_file(at("in/link")).unwrap();
                std::os::unix::fs::symlink(at("out/d"), at("in/link")).unwrap();
            }),
            ("another name of the same file", &|| {
                fs::hard_link(at("in/a"), at("out/other")).unwrap();
            }),
            ("a change through another name", &|| project.write("out/other", "3")),
            ("what was missing", &|| fs::create_dir_all(at("none/at/all")).unwrap()),
        ];
        for (name, change) in changes {
            let remembered = project.remembered();
            assert_eq!(remembered.len(), 7);
            assert!(remembered.is_same(), "before: {name}");
            change();
            assert!(!remembered.is_same(), "{name}");
        }
    }

    #[test]
    fn a_time_that_was_set_back_hides_nothing() {
        let project = Project::new();
        let remembered = project.remembered();
        let file = File::options().write(true).open(project.at("in/a")).unwrap();
        let before = file.metadata().unwrap().modified().unwrap();
        project.write("in/a", "2");
        file.set_modified(before).unwrap();
        assert_eq!(metadata(&project.at("in/a")).unwrap().modified().unwrap(), before);
        assert!(!remembered.is_same());
    }

    /// Other programs write to `/tmp` or a home folder all the time.
    #[test]
    fn names_in_a_folder_count_only_if_somebody_has_read_them() {
        let project = Project::new();
        project.remembered();
        let look = |look: &dyn Fn(&Path)| {
            project.remembered();
            let clock = Clock::read(&project.at("own/clock")).unwrap();
            let ((), notes) = noting(|| look(&project.at("out")));
            Remembered::of(notes, clock).unwrap()
        };
        let asked = look(&|folder| {
            assert!(is_dir(folder));
            canonicalize(folder).unwrap();
        });
        let read = look(&|folder| {
            read_dir(folder).unwrap();
            assert!(is_dir(folder));
        });
        project.write("out/new", "");
        assert!(asked.is_same());
        assert!(!read.is_same());

        fs::rename(project.at("out"), project.at("away")).unwrap();
        assert!(!asked.is_same(), "it is gone");
        fs::create_dir(project.at("out")).unwrap();
        assert!(!asked.is_same(), "it is another one");
        fs::remove_dir(project.at("out")).unwrap();
        std::os::unix::fs::symlink(project.at("away"), project.at("out")).unwrap();
        assert!(!asked.is_same(), "it is a link to the same one");
    }

    /// Two changes can have the same time. So only what is older than the look
    /// counts, and however the times fall, a change is never missed.
    #[test]
    fn a_change_right_after_a_look_is_noticed() {
        let project = Project::new();
        let mut sure = 0;
        for round in 0..3000 {
            if round % 3 == 0 {
                project.write("in/a", &format!("{round}"));
            }
            if let Some(remembered) = project.look() {
                sure += 1;
                project.write("in/a", &format!("{round} and more"));
                assert!(!remembered.is_same(), "{round}");
            }
        }
        assert!(sure > 0, "nothing was ever sure");
    }

    #[test]
    fn what_changes_during_a_look_is_not_remembered() {
        let project = Project::new();
        project.remembered();
        let clock = Clock::read(&project.at("own/clock")).unwrap();
        let (_, notes) = noting(|| read(&project.at("in/a")));
        project.write("in/a", "2");
        assert!(Remembered::of(notes, clock).is_none());

        project.remembered();
        let clock = Clock::read(&project.at("own/clock")).unwrap();
        let (_, notes) = noting(|| exists(&project.at("in/x")));
        project.write("in/x", "");
        assert!(Remembered::of(notes, clock).is_none(), "it is there now");
        let (_, notes) = noting(|| {
            exists(&project.at("in/x"));
            fs::remove_file(project.at("in/x")).unwrap();
            exists(&project.at("in/x"))
        });
        assert!(Remembered::of(notes, clock).is_none(), "it went during the look");
    }

    #[test]
    fn nothing_is_ever_in_the_null_device() {
        let project = Project::new();
        let link = project.at("in/empty");
        std::os::unix::fs::symlink("/dev/null", &link).unwrap();
        let look = |path: &Path| {
            thread::sleep(Duration::from_millis(50));
            fs::write("/dev/null", "1").unwrap();
            let clock = Clock::read(&project.at("own/clock")).unwrap();
            let (_, notes) = noting(|| read(path));
            Remembered::of(notes, clock)
        };
        let [device, behind_link] =
            [Path::new("/dev/null"), link.as_path()].map(|path| look(path).unwrap());
        fs::write("/dev/null", "2").unwrap();
        assert!(device.is_same() && behind_link.is_same());
        fs::remove_file(&link).unwrap();
        project.write("in/empty", "");
        assert!(!behind_link.is_same(), "it is a file now");
    }

    #[test]
    fn another_device_is_never_sure() {
        let project = Project::new();
        thread::sleep(Duration::from_millis(50));
        let clock = Clock::read(&project.at("own/clock")).unwrap();
        let (_, notes) = noting(|| exists(Path::new("/dev/zero")));
        assert!(Remembered::of(notes, clock).is_none());
    }

    #[test]
    fn a_time_in_the_future_is_never_sure() {
        let project = Project::new();
        project.remembered();
        let file = File::options().write(true).open(project.at("in/a")).unwrap();
        file.set_modified(SystemTime::now() + Duration::from_secs(3600)).unwrap();
        thread::sleep(Duration::from_millis(50));
        assert!(project.look().is_none());
    }
}
