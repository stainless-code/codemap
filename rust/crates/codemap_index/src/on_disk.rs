//! What the last look depended on, in a file beside the index. So a command that finds
//! nothing changed doesn't ask Git. See "A question by command" in `README.md`.
//!
//! Whatever is wrong with the file, or with writing it: then there is none, and the
//! command looks.

use std::env;
use std::ffi::OsString;
use std::fs::{self, File, Metadata};
use std::hash::Hasher;
use std::io::Write;
use std::path::{Path, PathBuf};

use codemap_disk::Remembered;
use codemap_project::{Config, state};
use rustc_hash::FxHasher;
use serde::{Deserialize, Serialize};

use crate::memory::{Moment, UpToDate, settings_text};

/// Those that decide where Git finds its settings, besides all that begin with `GIT_`.
const VARIABLES: [&str; 4] = ["HOME", "XDG_CONFIG_HOME", "DEVELOPER_DIR", "SUDO_UID"];
const STARTS: [&str; 2] = ["GIT_", "CODEMAP_"];

/// Everything but the places.
#[derive(Debug, Deserialize, Serialize)]
struct Header {
    surroundings: Surroundings,
    /// Which file of the disk this one is, and which one the index. A copy, or a file
    /// that somebody has checked in, always has other numbers.
    own_file: FileNumber,
    index_file: FileNumber,
    seen: UpToDate,
    names_in_state_dir: Vec<String>,
}

type FileNumber = (u64, u64);

/// What a server keeps as long as it runs, and what each command can have anew.
#[derive(Debug, PartialEq, Eq, Deserialize, Serialize)]
struct Surroundings {
    version: String,
    config: String,
    /// Of those that are set, and never what they say: CI hands tokens to Git in them.
    variables_hash: String,
    /// The program that `git` starts, and when somebody changed it
    git: Option<String>,
    user: u32,
}

impl Surroundings {
    fn now(config: &Config) -> Self {
        let counts = |name: &str| {
            VARIABLES.contains(&name) || STARTS.iter().any(|start| name.starts_with(start))
        };
        let text = |text: OsString| text.to_string_lossy().into_owned();
        let mut variables: Vec<(String, String)> = env::vars_os()
            .map(|(name, value)| (text(name), text(value)))
            .filter(|(name, _)| counts(name))
            .collect();
        variables.sort_unstable();
        Self {
            version: codemap_project::VERSION.to_owned(),
            config: settings_text(config),
            variables_hash: codemap_text::hash(&format!("{variables:?}")),
            git: find_git(),
            user: user(),
        }
    }
}

fn find_git() -> Option<String> {
    let paths = env::var_os("PATH")?;
    let (path, found) = env::split_paths(&paths).find_map(|folder| {
        let path = folder.join("git");
        let found = fs::metadata(&path).ok().filter(Metadata::is_file)?;
        Some((path, found))
    })?;
    Some(format!("{} {} {:?}", path.display(), found.len(), found.modified().ok()?))
}

#[cfg(unix)]
fn user() -> u32 {
    rustix::process::getuid().as_raw()
}

#[cfg(unix)]
fn number_of(found: &Metadata) -> FileNumber {
    use std::os::unix::fs::MetadataExt;
    (found.dev(), found.ino())
}

/// Windows has them, but Rust doesn't tell them yet. So there, nothing is kept.
#[cfg(not(unix))]
const fn user() -> u32 {
    0
}

#[cfg(not(unix))]
const fn number_of(_: &Metadata) -> FileNumber {
    (0, 0)
}

fn place(config: &Config) -> PathBuf {
    config.state_dir.join(state::SEEN)
}

pub(crate) fn load(config: &Config) -> Option<Moment> {
    if !cfg!(unix) {
        return None;
    }
    let place = place(config);
    let own_file = number_of(&fs::symlink_metadata(&place).ok()?);
    let index_file = number_of(&fs::metadata(&config.database).ok()?);
    let (header, places) = read(&fs::read(&place).ok()?)?;
    let is_ours = header.own_file == own_file
        && header.index_file == index_file
        && header.surroundings == Surroundings::now(config);
    let Header { surroundings, seen, names_in_state_dir, .. } = header;
    is_ours.then(|| Moment::new(surroundings.config, seen, names_in_state_dir, places))
}

/// The sum of all the rest, the length of the header, the header, and the places.
fn read(bytes: &[u8]) -> Option<(Header, Remembered)> {
    let (sum, rest) = bytes.split_at_checked(8)?;
    if u64::from_le_bytes(sum.try_into().ok()?) != sum_of(rest) {
        return None;
    }
    let (length, rest) = rest.split_at_checked(8)?;
    let length = usize::try_from(u64::from_le_bytes(length.try_into().ok()?)).ok()?;
    let (header, places) = rest.split_at_checked(length)?;
    Some((serde_json::from_slice(header).ok()?, Remembered::from_bytes(places)?))
}

fn write(header: &Header, places: &Remembered) -> Option<Vec<u8>> {
    let header = serde_json::to_vec(header).ok()?;
    let length = u64::try_from(header.len()).ok()?.to_le_bytes();
    let rest = [&length[..], &header, &places.to_bytes()?].concat();
    Some([&sum_of(&rest).to_le_bytes()[..], &rest].concat())
}

/// It finds damage, and no intention.
fn sum_of(bytes: &[u8]) -> u64 {
    let mut hasher = FxHasher::default();
    hasher.write(bytes);
    hasher.write_usize(bytes.len());
    hasher.finish()
}

/// In one piece: whoever reads meanwhile gets the old one.
pub(crate) fn save(config: &Config, moment: &Moment) {
    if !cfg!(unix) {
        return;
    }
    let unfinished = state::passing_file(&config.state_dir);
    if save_to(&unfinished, config, moment).is_none() {
        drop(fs::remove_file(unfinished));
    }
}

fn save_to(unfinished: &Path, config: &Config, moment: &Moment) -> Option<()> {
    let index_file = number_of(&fs::metadata(&config.database).ok()?);
    let mut file = File::create_new(unfinished).ok()?;
    let header = Header {
        surroundings: Surroundings::now(config),
        own_file: number_of(&file.metadata().ok()?),
        index_file,
        seen: moment.seen.clone(),
        names_in_state_dir: moment.names_in_state_dir.clone(),
    };
    file.write_all(&write(&header, &moment.places)?).ok()?;
    drop(file);
    fs::rename(unfinished, place(config)).ok()
}

#[cfg(unix)]
#[cfg(test)]
mod tests {
    use codemap_db::rusqlite::Connection;
    use codemap_disk::{Clock, noting, symlink_metadata};
    use codemap_project::config::Overrides;

    use super::*;
    use crate::inspect::OfGit;
    use crate::memory::Index;

    /// Of each length, and with each byte changed.
    #[test]
    fn nothing_that_is_damaged_is_read() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("a.ts"), "").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        let clock = Clock::read(&folder.path().join("clock")).unwrap();
        let (_, notes) = noting(|| symlink_metadata(&folder.path().join("a.ts")));
        let places = Remembered::of(notes, clock).unwrap();
        let db = Connection::open_in_memory().unwrap();
        codemap_db::create_tables(&db).unwrap();
        let header = Header {
            surroundings: Surroundings {
                version: String::new(),
                config: "all".to_owned(),
                variables_hash: "a".to_owned(),
                git: None,
                user: 1,
            },
            own_file: (1, 2),
            index_file: (1, 3),
            seen: UpToDate {
                index: Index::of(&db).unwrap(),
                commit: "c".to_owned(),
                churn: true,
                git: OfGit { closed: vec!["dist/".to_owned()], settings: None },
            },
            names_in_state_dir: Vec::new(),
        };
        let whole = write(&header, &places).unwrap();
        assert!(read(&whole).is_some());
        for at in 0..whole.len() {
            assert!(read(&whole[..at]).is_none(), "cut off at {at}");
            let mut other = whole.clone();
            other[at] ^= 1 << (at % 8);
            assert!(read(&other).is_none(), "changed at {at}");
        }
    }

    /// As after an update of the program: the project, the index and the memory of the
    /// last look are as they were, but this version would make another index.
    #[test]
    fn an_index_of_another_version_is_not_taken_over() {
        let folder = tempfile::tempdir().unwrap();
        let state_dir = folder.path().join(".codemap");
        fs::create_dir(&state_dir).unwrap();
        let settings = Overrides::default();
        let config = Config::load(folder.path(), &state_dir, None, &settings, &mut |_| ()).unwrap();
        let db = Connection::open(&config.database).unwrap();
        codemap_db::create_tables(&db).unwrap();
        for (version, is_taken) in [(codemap_db::SCHEMA_VERSION, true), ("1", false)] {
            codemap_db::set_meta(&db, "schema_version", version).unwrap();
            // What has just changed is never sure.
            std::thread::sleep(std::time::Duration::from_millis(50));
            let clock = Clock::read(&folder.path().join("clock")).unwrap();
            let (_, notes) = noting(|| symlink_metadata(&state_dir));
            let places = Remembered::of(notes, clock).unwrap();
            let seen = UpToDate {
                index: Index::of(&db).unwrap(),
                commit: String::new(),
                churn: false,
                git: OfGit { closed: Vec::new(), settings: None },
            };
            let names = state::names_of_others(&config.root, &config.state_dir);
            let moment = Moment::new(settings_text(&config), seen, names, places);
            assert_eq!(moment.open(&config).is_some(), is_taken, "{version}");
        }
    }
}
