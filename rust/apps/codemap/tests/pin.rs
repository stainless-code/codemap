//! A project that wants another version. The download of a release in the format
//! of the TypeScript version is in `src/cli/version-pin.test.ts`.

#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::mpsc::{self, Receiver};
use std::thread;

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
        self.command(args).output().unwrap()
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
        for name in ["http_proxy", "https_proxy", "no_proxy", "all_proxy"] {
            command.env_remove(name).env_remove(name.to_uppercase());
        }
        command
            .args(["--root", self.path("project").to_str().unwrap()])
            .args(args)
            .env_remove("CODEMAP_ROOT")
            .env_remove("CODEMAP_STATE_DIR")
            .env("XDG_CACHE_HOME", self.path("cache"))
            .env("CODEMAP_DOWNLOAD_URL", format!("file://{}", self.path("release").display()));
        command
    }

    /// Answers as a proxy that has the release, and says what it was asked.
    fn proxy(&self) -> (String, Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://name:secret@{}", listener.local_addr().unwrap());
        let release = self.path("release");
        let (send, asked) = mpsc::channel();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
                let first = lines.next().unwrap().unwrap();
                lines.find(|line| line.as_ref().is_ok_and(String::is_empty));
                let file = first.split(' ').nth(1).and_then(|url| url.strip_prefix(ELSEWHERE));
                let body = file.and_then(|file| fs::read(release.join(&file[1..])).ok());
                let status = if body.is_some() { "200 OK" } else { "502 Bad Gateway" };
                let body = body.unwrap_or_default();
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .unwrap();
                stream.write_all(&body).unwrap();
                drop(send.send(first));
            }
        });
        (address, asked)
    }
}

/// Only a proxy can know this host.
const ELSEWHERE: &str = "http://codemap.invalid";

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

#[test]
fn downloads_through_a_proxy() {
    for name in ["http_proxy", "HTTP_PROXY"] {
        let pinned = Pinned::new(PROGRAM, |_| {});
        let (proxy, asked) = pinned.proxy();
        let mut command = pinned.command(&["query"]);
        let done = command.env(name, proxy).env("CODEMAP_DOWNLOAD_URL", ELSEWHERE).output();
        let done = done.unwrap();
        assert_eq!(done.status.code(), Some(7), "{name}: {done:?}");
        assert_eq!(asked.try_iter().count(), 2, "{name}");
    }
}

#[test]
fn a_download_over_https_asks_the_proxy_for_a_tunnel() {
    for name in ["https_proxy", "HTTPS_PROXY"] {
        let pinned = Pinned::new(PROGRAM, |_| {});
        let (proxy, asked) = pinned.proxy();
        let mut command = pinned.command(&["query"]);
        command.env(name, proxy).env("CODEMAP_DOWNLOAD_URL", "https://codemap.invalid");
        let errors = String::from_utf8(command.output().unwrap().stderr).unwrap();
        assert!(errors.contains("HTTPS_PROXY is set"), "{errors}");
        assert!(!errors.contains("secret"), "{errors}");
        let asked: Vec<String> = asked.try_iter().collect();
        assert_eq!(asked, ["CONNECT codemap.invalid:443 HTTP/1.1"], "{name}");
    }
}

#[test]
fn a_host_can_need_no_proxy() {
    for name in ["no_proxy", "NO_PROXY"] {
        let pinned = Pinned::new(PROGRAM, |_| {});
        let (proxy, asked) = pinned.proxy();
        let mut command = pinned.command(&["query"]);
        command.env("HTTPS_PROXY", proxy).env(name, "codemap.invalid");
        command.env("CODEMAP_DOWNLOAD_URL", "https://codemap.invalid");
        assert_eq!(command.output().unwrap().status.code(), Some(1), "{name}");
        assert_eq!(asked.try_iter().count(), 0, "{name}");
    }
}

/// The one of Alpine tries it without the proxy.
#[test]
fn says_that_wget_may_not_know_the_proxy() {
    let pinned = Pinned::new(PROGRAM, |_| {});
    let tools = pinned.path("tools");
    fs::create_dir(&tools).unwrap();
    fs::write(tools.join("wget"), "#!/bin/sh\necho 'wget: bad address' >&2\nexit 1\n").unwrap();
    fs::set_permissions(tools.join("wget"), fs::Permissions::from_mode(0o755)).unwrap();
    let mut command = pinned.command(&["query"]);
    command.env("PATH", tools).env("HTTPS_PROXY", "http://127.0.0.1:9");
    command.env("CODEMAP_DOWNLOAD_URL", "https://codemap.invalid");
    let errors = String::from_utf8(command.output().unwrap().stderr).unwrap();
    assert!(errors.contains("(bad address); the wget of Alpine can't use HTTPS_PROXY"), "{errors}");
}
