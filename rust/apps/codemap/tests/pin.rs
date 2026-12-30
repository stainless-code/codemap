//! A project that wants another version. The download of a release in the format
//! of the TypeScript version is in `src/cli/version-pin.test.ts`.

#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use tempfile::TempDir;

struct Pinned {
    folder: TempDir,
}

impl Pinned {
    /// A project that wants 9.9.9, and a release of it with this program.
    fn new(program: &str, add: impl FnOnce(&Path)) -> Self {
        let pinned = Self { folder: tempfile::tempdir().unwrap() };
        let state = pinned.path("project/.codemap");
        let unpacked = pinned.path("unpacked");
        let release = pinned.path("release/@stainless-code/codemap@9.9.9");
        for folder in [&state, &unpacked.join("lib"), &release] {
            fs::create_dir_all(folder).unwrap();
        }
        fs::write(state.join("version"), "9.9.9\n").unwrap();
        fs::write(unpacked.join("codemap"), program).unwrap();
        fs::set_permissions(unpacked.join("codemap"), fs::Permissions::from_mode(0o755)).unwrap();
        for text in ["LICENSE", "README.md", "lib/licences.txt"] {
            fs::write(unpacked.join(text), "text").unwrap();
        }
        add(&unpacked);
        let system = if cfg!(target_os = "macos") { "darwin" } else { "linux" };
        let processor = if cfg!(target_arch = "aarch64") { "arm64" } else { "amd64" };
        let archive = format!("codemap_9.9.9_{system}_{processor}.tar.gz");
        let mut tar = Command::new("tar");
        tar.env("COPYFILE_DISABLE", "1").arg("-czf").arg(release.join(&archive));
        tar.arg("-C").arg(&unpacked).args(["codemap", "LICENSE", "README.md", "lib"]);
        assert!(tar.status().unwrap().success());
        let sum = codemap_text::hash_of_bytes(&fs::read(release.join(&archive)).unwrap());
        fs::write(release.join("checksums.txt"), format!("{sum}  {archive}\n")).unwrap();
        pinned
    }

    fn path(&self, path: &str) -> PathBuf {
        self.folder.path().join(path)
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_codemap"))
            .args(["--root", self.path("project").to_str().unwrap()])
            .args(args)
            .env_remove("CODEMAP_ROOT")
            .env_remove("CODEMAP_STATE_DIR")
            .env("XDG_CACHE_HOME", self.path("cache"))
            .env("CODEMAP_DOWNLOAD_URL", format!("file://{}", self.path("release").display()))
            .output()
            .unwrap()
    }
}

/// Says its version, and otherwise its number and what it was asked.
const PROGRAM: &str = r#"#!/bin/sh
[ "$1" = --version ] && echo 9.9.9 && exit
echo "$$ $CODEMAP_PIN_RESOLVED $*"
exit 7
"#;

#[test]
fn becomes_the_version_that_the_project_wants() {
    let pinned = Pinned::new(PROGRAM, |_| {});
    let root = pinned.path("project").display().to_string();
    let first = pinned.run(&["query", "a b", "%c%"]);
    assert_eq!(first.status.code(), Some(7), "{first:?}");
    let said = String::from_utf8(first.stdout).unwrap();
    assert!(said.ends_with(&format!(" 1 --root {root} query a b %c%\n")), "{said}");
    let errors = String::from_utf8(first.stderr).unwrap();
    assert_eq!(errors, "codemap: this project pins 9.9.9; downloading it once…\n");

    fs::remove_dir_all(pinned.path("release")).unwrap();
    let second = pinned.run(&["query"]);
    assert_eq!((second.status.code(), &*second.stderr), (Some(7), &b""[..]));
}

#[test]
fn takes_no_archive_that_leads_elsewhere() {
    let pinned = Pinned::new(PROGRAM, |unpacked| {
        symlink("/etc", unpacked.join("lib/link")).unwrap();
    });
    let refused = pinned.run(&["query"]);
    let errors = String::from_utf8(refused.stderr).unwrap();
    assert_eq!(refused.status.code(), Some(1), "{errors}");
    assert!(errors.contains("archive contains a link or special file: link"), "{errors}");
    assert!(errors.contains("npm i -D @stainless-code/codemap@9.9.9"), "{errors}");
    let versions = fs::read_dir(pinned.path("cache/codemap/versions")).unwrap();
    let left: usize =
        versions.map(|entry| fs::read_dir(entry.unwrap().path()).unwrap().count()).sum();
    assert_eq!(left, 0, "something is left in the cache");
}

#[test]
fn a_program_of_another_version_is_not_kept() {
    let pinned = Pinned::new("#!/bin/sh\necho 9.9.8\n", |_| {});
    let refused = pinned.run(&["query"]);
    let errors = String::from_utf8(refused.stderr).unwrap();
    assert!(
        errors.contains("downloaded codemap reports version 9.9.8, expected 9.9.9"),
        "{errors}"
    );
}

/// As on a disk that allows no programs, which a home folder can be.
#[test]
fn says_what_helps_when_the_download_may_not_run() {
    let pinned = Pinned::new(PROGRAM, |unpacked| {
        let program = unpacked.join("codemap");
        fs::set_permissions(program, fs::Permissions::from_mode(0o644)).unwrap();
    });
    let refused = pinned.run(&["query"]);
    let errors = String::from_utf8(refused.stderr).unwrap();
    assert_eq!(refused.status.code(), Some(1), "{errors}");
    assert!(errors.contains("noexec"), "{errors}");
    assert!(errors.contains("set XDG_CACHE_HOME"), "{errors}");
}
