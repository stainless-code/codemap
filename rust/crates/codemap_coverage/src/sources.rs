use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use codemap_project::{Refusal, paths};

use crate::{Request, refusal};

const ISTANBUL: &str = "coverage-final.json";
const LCOV: &str = "lcov.info";

/// Where a report is.
pub(crate) enum Source {
    Istanbul(PathBuf),
    Lcov(PathBuf),
    /// One file for each process.
    V8 {
        folder: PathBuf,
        files: Vec<PathBuf>,
    },
}

impl Source {
    pub(crate) fn find(root: &Path, request: &Request) -> Result<Self, Refusal> {
        let check = |path: &Path| match confined(root, path) {
            Err(reason) if request.is_confined => Err(refusal(format!(
                "payload path \"{}\" refused — {reason}. Server transports only read payloads inside the project root; run `codemap ingest-coverage` locally for files elsewhere.",
                path.display()
            ))),
            _ => Ok(()),
        };
        // Before the first look at it: whether it is there is nobody's business.
        check(request.path)?;
        let path = paths::resolve(root, request.path);
        let Ok(found) = fs::metadata(&path) else {
            return Err(refusal(format!("path not found: {}", path.display())));
        };
        if request.is_runtime {
            if request.strip_prefix.is_some() {
                return Err(refusal(
                    "V8 coverage needs the files that ran, so it can't come from a checkout elsewhere. Write Istanbul JSON or LCOV there, for example with `c8 report --reporter=lcov`.".to_owned(),
                ));
            }
            let source = Self::runtime(path, found.is_dir())?;
            if let Self::V8 { files, .. } = &source {
                files.iter().try_for_each(|file| check(file))?;
            }
            return Ok(source);
        }
        let source = if found.is_dir() { Self::in_folder(&path)? } else { Self::file(path)? };
        check(source.path())?;
        Ok(source)
    }

    pub(crate) fn path(&self) -> &Path {
        match self {
            Self::Istanbul(path) | Self::Lcov(path) | Self::V8 { folder: path, .. } => path,
        }
    }

    /// When the oldest part of the report was written.
    pub(crate) fn time(&self) -> Option<SystemTime> {
        let written = |path: &Path| fs::metadata(path).ok()?.modified().ok();
        match self {
            Self::Istanbul(path) | Self::Lcov(path) => written(path),
            Self::V8 { files, .. } => files.iter().filter_map(|path| written(path)).min(),
        }
    }

    fn file(path: PathBuf) -> Result<Self, Refusal> {
        let name = path.to_string_lossy();
        if name.ends_with(".json") {
            Ok(Self::Istanbul(path))
        } else if name.ends_with(".info") {
            Ok(Self::Lcov(path))
        } else {
            Err(refusal(format!(
                "cannot auto-detect format from \"{name}\". Expected a .json (Istanbul) or .info (LCOV) file, or a directory containing one."
            )))
        }
    }

    fn in_folder(folder: &Path) -> Result<Self, Refusal> {
        let [istanbul, lcov] = [ISTANBUL, LCOV].map(|name| folder.join(name));
        let folder = folder.display();
        match (istanbul.exists(), lcov.exists()) {
            (true, false) => Ok(Self::Istanbul(istanbul)),
            (false, true) => Ok(Self::Lcov(lcov)),
            (true, true) => Err(refusal(format!(
                "directory {folder} contains both {ISTANBUL} and {LCOV}. Pass the file path explicitly."
            ))),
            (false, false) => {
                Err(refusal(format!("directory {folder} contains neither {ISTANBUL} nor {LCOV}.")))
            }
        }
    }

    fn runtime(folder: PathBuf, is_folder: bool) -> Result<Self, Refusal> {
        let shown = folder.display();
        if !is_folder {
            return Err(Refusal(format!(
                "codemap ingest-coverage --runtime: expected a directory (NODE_V8_COVERAGE-style), got file {shown}"
            )));
        }
        let entries = fs::read_dir(&folder)
            .map_err(|error| refusal(format!("{shown} can't be read: {error}")))?;
        let mut files: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .filter(|entry| {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                name.starts_with("coverage-") && name.ends_with(".json")
            })
            .map(|entry| entry.path())
            .collect();
        files.sort();
        if files.is_empty() {
            return Err(Refusal(format!(
                "codemap ingest-coverage --runtime: directory {shown} contains no coverage-*.json files. NODE_V8_COVERAGE writes coverage-<pid>-<ts>-<seq>.json — point --runtime at the directory the test runner wrote to."
            )));
        }
        Ok(Self::V8 { folder, files })
    }
}

/// The path without `.` and `..`, or why it leads out of the project.
pub(crate) fn confined(root: &Path, path: &Path) -> Result<PathBuf, &'static str> {
    let absolute = paths::resolve(root, path);
    if !absolute.starts_with(root) {
        return Err("path escapes project root");
    }
    if !paths::canonical(&absolute).starts_with(paths::canonical(root)) {
        return Err("path escapes via symlink");
    }
    Ok(absolute)
}
