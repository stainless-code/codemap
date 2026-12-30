//! A repository can bring links in its state folder. codemap writes to none of
//! the files that they lead to.

#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;

struct Project {
    folder: TempDir,
}

const MINE: &str = "What I must not forget.\n";
const COUNT: &str = "SELECT count(*) AS n FROM files";

impl Project {
    fn new() -> Self {
        let project = Self { folder: tempfile::tempdir().unwrap() };
        fs::create_dir_all(project.state()).unwrap();
        fs::write(project.root().join("a.ts"), "export function a() {}\n").unwrap();
        fs::write(project.root().join("broken.ts"), "export function (\n").unwrap();
        project
    }

    fn root(&self) -> PathBuf {
        self.folder.path().join("project")
    }

    fn state(&self) -> PathBuf {
        self.root().join(".codemap")
    }

    /// The exit code, and all that it says.
    fn codemap(&self, args: &[&str]) -> (i32, String) {
        let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
            .current_dir(self.root())
            .env_remove("CODEMAP_ROOT")
            .env_remove("CODEMAP_STATE_DIR")
            .args(args)
            .output()
            .unwrap();
        let said = [output.stdout, output.stderr].concat();
        (output.status.code().unwrap(), String::from_utf8(said).unwrap())
    }

    fn git(&self, args: &[&str]) {
        let author = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
        let done = Command::new("git").current_dir(self.root()).args(author).args(args).output();
        assert!(done.unwrap().status.success(), "{args:?}");
    }
}

fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|found| found.is_symlink())
}

#[test]
fn small_files_take_the_place_of_links() {
    for exists in [true, false] {
        let project = Project::new();
        let names = [".gitignore", "errors.log", "index.lock", "index.lock.next"];
        let target = |name: &str| project.folder.path().join(format!("{name}.mine"));
        for name in names {
            if exists {
                fs::write(target(name), MINE).unwrap();
            }
            symlink(target(name), project.state().join(name)).unwrap();
        }
        let (code, said) = project.codemap(&["--full"]);
        assert_eq!(code, 0, "{said}");
        for name in names {
            let now = fs::read_to_string(target(name)).ok();
            assert_eq!(now.as_deref(), exists.then_some(MINE), "{name}");
            // Nothing writes to the last one any more.
            assert_eq!(is_link(&project.state().join(name)), name == "index.lock.next", "{name}");
        }
        let log = fs::read_to_string(project.state().join("errors.log")).unwrap();
        assert!(log.contains("broken.ts"), "{log}");
        assert!(project.state().join(".gitignore").exists());
    }
}

/// Also those that SQLite puts beside it.
#[test]
fn an_index_behind_a_link_is_refused() {
    let other = Project::new();
    assert_eq!(other.codemap(&["--full"]).0, 0);
    let index = other.state().join("index.db");
    let before = fs::read(&index).unwrap();
    for name in ["index.db", "index.db-wal", "index.db-shm"] {
        for exists in [true, false] {
            let project = Project::new();
            if name != "index.db" {
                assert_eq!(project.codemap(&["--full"]).0, 0);
            }
            let missing = other.folder.path().join("missing");
            let link = project.state().join(name);
            drop(fs::remove_file(&link));
            symlink(if exists { &index } else { &missing }, link).unwrap();
            for args in [
                &["query", COUNT][..],
                &["--full"],
                &["--files", "a.ts"],
                &["show", "a"],
                &["query", "--no-auto-index", COUNT],
            ] {
                let (code, said) = project.codemap(args);
                assert_eq!(code, 1, "{name} {args:?}: {said}");
                assert!(said.contains(&format!("{name} is a link")), "{name} {args:?}: {said}");
                assert_eq!(fs::read(&index).unwrap(), before, "{name} {args:?}");
                assert!(!missing.exists(), "{name} {args:?}");
            }
            assert!(project.codemap(&["--full"]).1.contains("`databasePath`"));
        }
    }
}

#[test]
fn the_state_folder_may_be_a_link_that_git_does_not_track() {
    let project = Project::new();
    let elsewhere = project.folder.path().join("elsewhere");
    fs::remove_dir(project.state()).unwrap();
    fs::create_dir(&elsewhere).unwrap();
    symlink(&elsewhere, project.state()).unwrap();
    project.git(&["init", "-q"]);
    project.git(&["add", "a.ts"]);
    let (code, said) = project.codemap(&["query", COUNT]);
    assert_eq!(code, 0, "{said}");
    assert!(elsewhere.join("index.db").exists());

    fs::remove_dir_all(&elsewhere).unwrap();
    fs::create_dir(&elsewhere).unwrap();
    project.git(&["add", "-f", ".codemap"]);
    for args in [&["query", COUNT][..], &["--full"], &["unlock"], &["changes"], &["gate"]] {
        let (code, said) = project.codemap(args);
        assert_eq!(code, 1, "{args:?}: {said}");
        assert!(said.contains(".codemap is a link"), "{args:?}: {said}");
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0, "{args:?}");
    }
}

/// The indexes of other commits are in a folder of their own.
#[test]
fn a_folder_takes_the_place_of_a_link() {
    let project = Project::new();
    project.git(&["init", "-q"]);
    project.git(&["add", "a.ts"]);
    project.git(&["commit", "-qm", "a"]);
    fs::write(project.root().join("a.ts"), "export function b() {}\n").unwrap();
    let elsewhere = project.folder.path().join("elsewhere");
    let mine = elsewhere.join("v1.1-0123456789");
    fs::create_dir_all(&mine).unwrap();
    symlink(&elsewhere, project.state().join("audit-cache")).unwrap();
    let (code, said) = project.codemap(&["changes"]);
    assert_eq!(code, 0, "{said}");
    assert!(said.contains("`b`"), "{said}");
    assert!(mine.exists());
    assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 1);
    assert!(!is_link(&project.state().join("audit-cache")));
}

#[test]
fn a_project_behind_a_link_is_the_same_project() {
    let project = Project::new();
    let link = project.folder.path().join("linked");
    symlink(project.root(), &link).unwrap();
    let root = link.to_str().unwrap();
    assert_eq!(project.codemap(&["--root", root, "--full"]).0, 0);
    let args = ["--root", root, "query", "--json", "--no-auto-index", COUNT];
    assert_eq!(project.codemap(&args), (0, "[{\"n\":2}]\n".to_owned()));
    assert_eq!(project.codemap(&args[2..]), (0, "[{\"n\":2}]\n".to_owned()));
}
