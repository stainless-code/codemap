//! A Git repository for one test.

use std::ffi::OsStr;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use codemap_project::paths;
use tempfile::TempDir;

pub struct Repository {
    _folder: TempDir,
    pub top: PathBuf,
}

pub const CODE: &str = "export {};\n";
pub const NOTHING: [&str; 0] = [];
pub const NO_FILES: [(&str, &str); 0] = [];

impl Repository {
    pub fn new<P: AsRef<Path>>(files: &[(P, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let top = paths::canonical(folder.path());
        let repository = Self { _folder: folder, top };
        repository.git(&["init", "-q", "-b", "main"]);
        repository.write(files);
        repository.commit();
        repository
    }

    pub fn write<P: AsRef<Path>>(&self, files: &[(P, &str)]) {
        for (path, text) in files {
            let path = self.top.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }

    pub fn commit(&self) -> String {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "--allow-empty", "-m", "change"]);
        self.git(&["rev-parse", "HEAD"])
    }

    pub fn git<A: AsRef<OsStr>>(&self, args: &[A]) -> String {
        self.git_with(args, "")
    }

    fn git_with<A: AsRef<OsStr>>(&self, args: &[A], input: &str) -> String {
        let mut git = Command::new("git");
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().starts_with("GIT_") {
                git.env_remove(name);
            }
        }
        git.args(["-c", "user.name=Test", "-c", "user.email=test@example.com"]);
        git.args(["-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always"]);
        git.args(args).current_dir(&self.top).stdin(Stdio::piped()).stdout(Stdio::piped());
        let mut started = git.stderr(Stdio::piped()).spawn().unwrap();
        started.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let output = started.wait_with_output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim_ascii().to_owned()
    }

    /// A commit with files that the disk may not be able to hold.
    pub fn commit_entries(&self, entries: &[(&str, &str, &str)]) -> String {
        let mut index = String::new();
        for (mode, path, text) in entries {
            let blob = self.git_with(&["hash-object", "-w", "--stdin"], text);
            index += &format!("{mode} {blob}\t{path}\n");
        }
        self.git(&["read-tree", "--empty"]);
        self.git_with(&["update-index", "--index-info"], &index);
        let tree = self.git(&["write-tree"]);
        self.git(&["commit-tree", &tree, "-m", "entries"])
    }
}
