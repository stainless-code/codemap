//! A Git repository for one test.

use std::ffi::OsStr;
use std::fmt::Write as _;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use codemap_project::paths;
use tempfile::TempDir;

pub(crate) struct Repository {
    _folder: TempDir,
    pub(crate) top: PathBuf,
}

pub(crate) const CODE: &str = "export {};\n";
pub(crate) const NOTHING: [&str; 0] = [];
pub(crate) const NO_FILES: [(&str, &str); 0] = [];

impl Repository {
    pub(crate) fn new<P: AsRef<Path>>(files: &[(P, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let top = paths::canonical(folder.path());
        let repository = Self { _folder: folder, top };
        repository.git(&["init", "-q", "-b", "main"]);
        // Git for Windows asks the settings of the computer, which have no say here.
        repository.git(&["config", "core.symlinks", "true"]);
        repository.write(files);
        repository.commit();
        repository
    }

    pub(crate) fn write<P: AsRef<Path>>(&self, files: &[(P, &str)]) {
        for (path, text) in files {
            let path = self.top.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }

    pub(crate) fn commit(&self) -> String {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "--allow-empty", "-m", "change"]);
        self.git(&["rev-parse", "HEAD"])
    }

    pub(crate) fn git<A: AsRef<OsStr>>(&self, args: &[A]) -> String {
        self.git_with(args, "")
    }

    pub(crate) fn try_git<A: AsRef<OsStr>>(&self, args: &[A]) -> bool {
        self.run_git(args, "").status.success()
    }

    pub(crate) fn read(&self, path: &str) -> String {
        fs::read_to_string(self.top.join(path)).unwrap()
    }

    fn git_with<A: AsRef<OsStr>>(&self, args: &[A], input: &str) -> String {
        let output = self.run_git(args, input);
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim_ascii().to_owned()
    }

    fn run_git<A: AsRef<OsStr>>(&self, args: &[A], input: &str) -> Output {
        let mut git = Command::new("git");
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().starts_with("GIT_") {
                git.env_remove(name);
            }
        }
        // The settings of this computer have no say, for example its git-lfs.
        git.env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_CONFIG_GLOBAL", self.top.join("none"));
        git.args(["-c", "user.name=Test", "-c", "user.email=test@example.com"]);
        git.args(["-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always"]);
        git.args(args).current_dir(&self.top).stdin(Stdio::piped()).stdout(Stdio::piped());
        let mut started = git.stderr(Stdio::piped()).spawn().unwrap();
        started.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        started.wait_with_output().unwrap()
    }

    /// A commit with one file in a folder, whose name nobody checks.
    pub(crate) fn commit_in_folder(&self, folder: &str) -> String {
        let blob = self.git_with(&["hash-object", "-w", "--stdin"], CODE);
        let inner = self.git_with(&["mktree"], &format!("100644 blob {blob}\tx.ts\n"));
        let tree = self.git_with(&["mktree"], &format!("040000 tree {inner}\t{folder}\n"));
        self.git(&["commit-tree", &tree, "-m", "folder"])
    }

    /// A commit with files that the disk may not be able to hold.
    pub(crate) fn commit_entries(&self, entries: &[(&str, &str, &str)]) -> String {
        let mut index = String::new();
        for (mode, path, text) in entries {
            let blob = self.git_with(&["hash-object", "-w", "--stdin"], text);
            writeln!(index, "{mode} {blob}\t{path}").unwrap();
        }
        self.git(&["read-tree", "--empty"]);
        self.git_with(&["update-index", "--index-info"], &index);
        let tree = self.git(&["write-tree"]);
        self.git(&["commit-tree", &tree, "-m", "entries"])
    }
}
