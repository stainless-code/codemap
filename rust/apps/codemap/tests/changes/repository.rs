//! A project in a Git repository of its own, for the tests of several files.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use tempfile::TempDir;

pub(crate) struct Project {
    folder: TempDir,
    pub(crate) root: PathBuf,
}

pub(crate) struct Answer {
    pub(crate) is_success: bool,
    pub(crate) out: String,
    pub(crate) notes: String,
}

fn run(program: &str, root: &Path, args: &[&str], input: &str) -> Answer {
    let mut command = Command::new(program);
    for (name, _) in std::env::vars_os() {
        let name = name.to_string_lossy().into_owned();
        if name.starts_with("GIT_") || name.starts_with("CODEMAP_") {
            command.env_remove(name);
        }
    }
    command.current_dir(root).args(args).stdin(Stdio::piped());
    let mut started = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    // Not everybody reads it.
    drop(started.stdin.take().unwrap().write_all(input.as_bytes()));
    let output = started.wait_with_output().unwrap();
    Answer {
        is_success: output.status.success(),
        out: String::from_utf8(output.stdout).unwrap(),
        notes: String::from_utf8(output.stderr).unwrap(),
    }
}

impl Project {
    pub(crate) fn new(files: &[(&str, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap().join("project");
        fs::create_dir(&root).unwrap();
        let project = Self { folder, root };
        project.git(&["init", "-q", "-b", "main"]);
        project.write(&[(".gitignore", ".codemap/index*\n.codemap/audit-cache\n")]);
        project.write(files);
        project.commit();
        project
    }

    pub(crate) fn at(&self, root: PathBuf) -> Self {
        Self { folder: tempfile::tempdir_in(self.folder.path()).unwrap(), root }
    }

    pub(crate) fn write(&self, files: &[(&str, &str)]) {
        for (path, text) in files {
            let path = self.root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }

    pub(crate) fn git(&self, args: &[&str]) -> String {
        let settings = [
            "user.name=t",
            "user.email=t@example.com",
            "commit.gpgsign=false",
            "protocol.file.allow=always",
        ];
        let settings = settings.iter().flat_map(|setting| ["-c", setting]);
        let args: Vec<&str> = settings.chain(args.iter().copied()).collect();
        let answer = run("git", &self.root, &args, "");
        assert!(answer.is_success, "{args:?}: {}", answer.notes);
        answer.out
    }

    pub(crate) fn commit(&self) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "change"]);
    }

    pub(crate) fn codemap(&self, args: &[&str]) -> Answer {
        self.codemap_with(args, "")
    }

    pub(crate) fn codemap_with(&self, args: &[&str], input: &str) -> Answer {
        run(env!("CARGO_BIN_EXE_codemap"), &self.root, args, input)
    }

    /// The folder around the project, for whatever lies beside it.
    pub(crate) fn around(&self) -> &Path {
        self.folder.path()
    }

    /// The tests that `affected` names, for these arguments.
    pub(crate) fn affected(&self, args: &[&str]) -> Vec<String> {
        let answer = self.codemap(&[&["affected"], args].concat());
        assert!(answer.is_success, "{}", answer.notes);
        tests_in(&answer)
    }
}

pub(crate) fn tests_in(answer: &Answer) -> Vec<String> {
    answer
        .out
        .split_terminator('\n')
        .map(|line| line.split('\t').next().unwrap().to_owned())
        .collect()
}
