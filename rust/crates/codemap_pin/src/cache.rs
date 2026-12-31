use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use codemap_index::is_alive;
use codemap_project::Refusal;

use crate::run::Program;
use crate::{Pin, archive, download, refuse};

const STAGE: &str = ".stage-";
/// Of versions before 0.13.
const OLD_STAGE: &str = ".download-";
const DAY: Duration = Duration::from_hours(24);

const RELEASES: &str = "https://github.com/stainless-code/codemap/releases/download";

/// The names of this system in the files of a release.
struct Platform {
    system: &'static str,
    processor: &'static str,
}

impl Platform {
    fn here() -> Self {
        Self {
            system: match env::consts::OS {
                "macos" => "darwin",
                system => system,
            },
            processor: match env::consts::ARCH {
                "x86_64" => "amd64",
                "aarch64" => "arm64",
                processor => processor,
            },
        }
    }

    /// The best one first, nothing if a release has none for it.
    fn archives(&self, version: &str) -> Vec<String> {
        let Self { system, processor } = self;
        let (ending, processors) = match (*system, *processor) {
            ("darwin" | "linux", "amd64" | "arm64") => ("tar.gz", vec![*processor]),
            ("windows", "amd64") => ("zip", vec!["amd64"]),
            // Up to 0.18, there is only the one that Windows emulates.
            ("windows", "arm64") => ("zip", vec!["arm64", "amd64"]),
            _ => return Vec::new(),
        };
        let file = |processor| format!("codemap_{version}_{system}_{processor}.{ending}");
        processors.into_iter().map(file).collect()
    }
}

/// The same as for the TypeScript version, so both take what the other fetched.
fn folder_of_user() -> Result<PathBuf, Refusal> {
    let (variable, below, home) = if cfg!(windows) {
        ("LOCALAPPDATA", "AppData/Local", "LOCALAPPDATA")
    } else {
        ("XDG_CACHE_HOME", ".cache", "HOME or XDG_CACHE_HOME")
    };
    let given = env::var_os(variable).map(PathBuf::from).filter(|folder| folder.is_absolute());
    given
        .or_else(|| env::home_dir().filter(|home| home.is_absolute()).map(|home| home.join(below)))
        .map(|folder| folder.join("codemap"))
        .ok_or_else(|| refuse(format!("no folder for codemap's cache: set {home}")))
}

pub(crate) fn find_or_fetch(pin: &Pin) -> Result<Program, Refusal> {
    let platform = Platform::here();
    let folder = folder_of_user()?
        .join("versions")
        .join(format!("{}-{}", platform.system, platform.processor));
    let place = folder.join(&pin.version);
    if let Some(program) = Program::find(&place) {
        return Ok(program);
    }
    let version = &pin.version;
    let files = platform.archives(version);
    if files.is_empty() {
        return Err(refuse(format!(
            "this project pins {version}, but there is no standalone codemap archive for {}/{}; {}",
            platform.system,
            platform.processor,
            way_out(pin)
        )));
    }
    drop(writeln!(io::stderr(), "codemap: this project pins {version}; downloading it once…"));
    remove_old_stages(&folder);
    let stage = folder.join(format!("{STAGE}{}", process::id()));
    let fetched = fetch(&files, &stage, &place, pin);
    // What can't be removed now goes with a later download.
    drop(fs::remove_dir_all(&stage));
    fetched.map_err(|reason| {
        refuse(format!(
            "this project pins {version}, but downloading it failed ({reason}); {}",
            way_out(pin)
        ))
    })
}

pub(crate) fn way_out(Pin { version, file }: &Pin) -> String {
    format!(
        "add @stainless-code/codemap@{version} to this project (npm i -D @stainless-code/codemap@{version}), or change the pin in {}",
        file.display()
    )
}

fn fetch(files: &[String], stage: &Path, place: &Path, pin: &Pin) -> Result<Program, String> {
    let given = env::var("CODEMAP_DOWNLOAD_URL").unwrap_or_default();
    let base = match given.trim_ascii() {
        "" => RELEASES,
        given => given.trim_end_matches('/'),
    };
    let release = format!("{base}/@stainless-code/codemap@{}", pin.version);
    fs::create_dir_all(stage).map_err(|error| format!("{}: {error}", stage.display()))?;
    let archive = download::verified_archive(&release, files, stage)?;
    let unpacked = stage.join("app");
    archive::unpack(&archive, &unpacked)?;
    let program = Program::find(&unpacked).ok_or("the archive does not contain a program")?;
    program.try_version(&pin.version)?;
    move_into(&unpacked, place).map_err(|error| format!("{}: {error}", place.display()))?;
    Program::find(place).ok_or_else(|| format!("{} is not complete", place.display()))
}

fn move_into(unpacked: &Path, place: &Path) -> io::Result<()> {
    // Windows can hold the files of a program for a moment after it ended.
    let patience = Duration::from_secs(if cfg!(windows) { 5 } else { 0 });
    let end = Instant::now() + patience;
    loop {
        // Another start was faster, or a part of an old download is there.
        if fs::rename(unpacked, place).is_ok() || Program::find(place).is_some() {
            return Ok(());
        }
        let moved = fs::remove_dir_all(place).and_then(|()| fs::rename(unpacked, place));
        match moved {
            Err(error) if Instant::now() >= end => return Err(error),
            Err(_) => thread::sleep(Duration::from_millis(100)),
            Ok(()) => return Ok(()),
        }
    }
}

/// Those of programs that ended too early.
fn remove_old_stages(folder: &Path) {
    let Ok(entries) = fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let of_program = name.strip_prefix(STAGE);
        if of_program.is_none() && !name.starts_with(OLD_STAGE) {
            continue;
        }
        let has_ended = of_program.and_then(|id| id.parse().ok()).is_some_and(|id| !is_alive(id));
        let changed = entry.metadata().and_then(|found| found.modified()).ok();
        let is_old = changed
            .and_then(|changed| SystemTime::now().duration_since(changed).ok())
            .is_some_and(|age| age > DAY);
        if has_ended || is_old {
            drop(fs::remove_dir_all(entry.path()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_on_arm_can_also_take_the_other_program() {
        let of = |system, processor| Platform { system, processor }.archives("1.2.3");
        assert_eq!(
            of("windows", "arm64"),
            ["codemap_1.2.3_windows_arm64.zip", "codemap_1.2.3_windows_amd64.zip"]
        );
        assert_eq!(of("darwin", "arm64"), ["codemap_1.2.3_darwin_arm64.tar.gz"]);
        assert_eq!(of("freebsd", "amd64"), Vec::<String>::new());
    }
}
