//! Small projects for tests, made step by step. `src/test-helpers/project-steps.ts`
//! makes the same.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use tempfile::TempDir;

#[path = "../../../../tasks/link.rs"]
mod link;

const DATE: &str = "2026-01-01T00:00:00Z";

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Step {
    git: Option<Vec<String>>,
    write: BTreeMap<String, Content>,
    link: BTreeMap<String, String>,
    delete: Vec<String>,
    commit_all_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Content {
    Text(String),
    Repeated(String, usize),
    Bytes { hex: String },
}

impl Content {
    fn bytes(&self) -> Vec<u8> {
        match self {
            Self::Text(text) => text.clone().into_bytes(),
            Self::Repeated(text, times) => text.repeat(*times).into_bytes(),
            Self::Bytes { hex } => (0..hex.len())
                .step_by(2)
                .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                .collect(),
        }
    }
}

/// Without what a hook, or the person who runs the tests, has set.
fn command(program: &str, folder: &Path, date: &str) -> Command {
    let mut command = Command::new(program);
    command.current_dir(folder).env_remove("CODEMAP_STATE_DIR").env_remove("CODEMAP_ROOT");
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GIT_") {
            command.env_remove(name);
        }
    }
    for role in ["AUTHOR", "COMMITTER"] {
        command
            .env(format!("GIT_{role}_NAME"), "Test")
            .env(format!("GIT_{role}_EMAIL"), "test@example.com")
            .env(format!("GIT_{role}_DATE"), date);
    }
    command
}

fn git(folder: &Path, args: &[&str], date: &str) {
    let output = command("git", folder, date).args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

fn place(top: &Path, path: &str) -> PathBuf {
    let place = top.join(path);
    fs::create_dir_all(place.parent().unwrap()).unwrap();
    place
}

/// A new folder, with a repository in it.
pub(crate) fn make(has_git: bool) -> (TempDir, PathBuf) {
    let folder = tempfile::tempdir().unwrap();
    let top = dunce::canonicalize(folder.path()).unwrap();
    if has_git {
        git(&top, &["init", "-q", "-b", "main"], DATE);
        git(&top, &["config", "commit.gpgsign", "false"], DATE);
    }
    (folder, top)
}

impl Step {
    pub(crate) fn apply(&self, top: &Path) {
        for (path, content) in &self.write {
            fs::write(place(top, path), content.bytes()).unwrap();
        }
        for (path, target) in &self.link {
            let has_other_place = cfg!(windows) && target == "/etc/hosts";
            let target =
                if has_other_place { r"C:\Windows\System32\drivers\etc\hosts" } else { target };
            link::link(target, &place(top, path)).unwrap();
        }
        for path in &self.delete {
            let place = top.join(path);
            // Windows takes a link to a folder for a folder.
            let is_folder = cfg!(windows) && place.is_dir();
            if is_folder { fs::remove_dir(place) } else { fs::remove_file(place) }.unwrap();
        }
        if let Some(args) = &self.git {
            git(top, &args.iter().map(String::as_str).collect::<Vec<_>>(), DATE);
        }
        if let Some(date) = &self.commit_all_at {
            git(top, &["add", "-A"], date);
            git(top, &["commit", "-q", "-m", "change"], date);
        }
    }
}

#[derive(Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Answer {
    pub(crate) code: Option<i32>,
    pub(crate) out: String,
    pub(crate) err: String,
}

pub(crate) fn command_for(root: &Path, args: &[impl AsRef<str>]) -> Command {
    let mut command = command(env!("CARGO_BIN_EXE_codemap"), root, "");
    command.args(["--root", root.to_str().unwrap()]).args(args.iter().map(AsRef::as_ref));
    command
}

pub(crate) fn codemap(root: &Path, args: &[impl AsRef<str>]) -> Answer {
    let output = command_for(root, args).output().unwrap();
    Answer {
        code: output.status.code(),
        out: String::from_utf8(output.stdout).unwrap(),
        err: String::from_utf8(output.stderr).unwrap(),
    }
}
