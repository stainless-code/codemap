//! Windows opens a window for a program whose caller has no console, and sends
//! Ctrl+C to everything in one console.

#![cfg(windows)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeSet;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use tempfile::TempDir;

const CODEMAP: &str = env!("CARGO_BIN_EXE_codemap");
/// As an editor starts a server.
const DETACHED_PROCESS: u32 = 0x8;
/// A console of its own that nobody sees.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct Project {
    folder: TempDir,
}

impl Project {
    fn new() -> Self {
        let project = Self { folder: tempfile::tempdir().unwrap() };
        fs::create_dir_all(project.path("project/.codemap")).unwrap();
        fs::write(project.path("project/a.ts"), "export const a = 1;\n").unwrap();
        project
    }

    /// It wants 9.9.9, which is there already. In truth that is this version.
    fn pinned() -> Self {
        let project = Self::new();
        fs::write(project.path("project/.codemap/version"), "9.9.9\n").unwrap();
        let program = project.pinned_program();
        fs::create_dir_all(program.parent().unwrap()).unwrap();
        fs::copy(CODEMAP, program).unwrap();
        project
    }

    fn pinned_program(&self) -> PathBuf {
        let processor = if cfg!(target_arch = "aarch64") { "arm64" } else { "amd64" };
        let folder = format!("cache/codemap/versions/windows-{processor}/9.9.9/lib");
        self.path(&folder).join("codemap.exe")
    }

    fn path(&self, path: &str) -> PathBuf {
        self.folder.path().join(path)
    }

    fn root(&self) -> String {
        self.path("project").display().to_string()
    }

    fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program);
        command
            .env("LOCALAPPDATA", self.path("cache"))
            .env("CODEMAP_DOWNLOAD_URL", "http://127.0.0.1:9")
            .env_remove("CODEMAP_ROOT")
            .env_remove("CODEMAP_STATE_DIR")
            .env_remove("CODEMAP_PIN_RESOLVED");
        command
    }

    fn script(&self, args: &[&str]) -> String {
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/console.ps1");
        let done = self
            .command("powershell")
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script])
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .unwrap();
        assert!(done.status.success(), "{done:?}");
        String::from_utf8(done.stdout).unwrap()
    }

    /// What is left of codemap and of the program that it started.
    fn after_ctrl_c(&self, args: &str, child: &str) -> Vec<String> {
        let args = format!("--root \"{}\" {args}", self.root());
        let said = self.script(&["ctrl-c", CODEMAP, &args, child]);
        said.split_whitespace().map(str::to_owned).collect()
    }

    fn windows(&self) -> BTreeSet<String> {
        self.script(&["windows"]).split_whitespace().map(str::to_owned).collect()
    }
}

#[test]
fn ctrl_c_reaches_a_pinned_version() {
    let project = Project::pinned();
    assert_eq!(project.after_ctrl_c("mcp --no-watch", "codemap.exe"), ["ended", "ended"]);
}

#[test]
fn ctrl_c_reaches_a_config_that_never_ends() {
    let project = Project::new();
    let endless =
        "setInterval(() => {}, 1000);\nawait new Promise(() => {});\nexport default {};\n";
    fs::write(project.path("project/.codemap/config.js"), endless).unwrap();
    assert_eq!(project.after_ctrl_c("--full", "node.exe"), ["ended", "ended"]);
}

#[test]
fn the_output_of_a_pinned_version_arrives() {
    let project = Project::pinned();
    for flags in [0, CREATE_NO_WINDOW, DETACHED_PROCESS] {
        let run = |args: &[&str]| {
            let mut command = project.command(CODEMAP);
            command.args(["--root", &project.root()]).args(args).creation_flags(flags);
            let done = command.output().unwrap();
            let said = [done.stdout, done.stderr].map(|said| String::from_utf8(said).unwrap());
            (done.status.code(), said)
        };
        let (code, [_, errors]) = run(&["--full"]);
        assert_eq!(code, Some(0), "{flags}: {errors}");
        let (code, [rows, errors]) =
            run(&["query", "--json", "SELECT path FROM files WHERE language = 'ts'"]);
        assert_eq!(
            (code, rows.trim_ascii()),
            (Some(0), r#"[{"path":"a.ts"}]"#),
            "{flags}: {errors}"
        );
        let (code, [refusal, _]) = run(&["query", "--json", "SELECT"]);
        assert_eq!(code, Some(1), "{flags}: {refusal}");
        assert!(refusal.starts_with(r#"{"error":"#), "{flags}: {refusal}");
    }
}

#[test]
fn a_pinned_server_of_an_editor_opens_no_window() {
    let project = Project::pinned();
    let server = ["--root", &project.root(), "mcp", "--no-watch"].map(str::to_owned);

    let before = project.windows();
    let own = answering(project.command(CODEMAP).args(&server));
    // A window can take a moment.
    thread::sleep(Duration::from_secs(3));
    let with_own = project.windows();
    end(own);
    assert_eq!(with_own.difference(&before).count(), 0);

    // Otherwise the test would see nothing, whatever codemap does.
    let program = project.pinned_program();
    let other = answering(project.command("cmd").arg("/c").arg(program).args(&server));
    let until = Instant::now() + Duration::from_secs(20);
    while project.windows().difference(&before).count() == 0 {
        assert!(Instant::now() < until, "no window here for a program that isn't told to hide");
    }
    end(other);
}

/// A server without a console that has answered once.
fn answering(command: &mut Command) -> Child {
    command.creation_flags(DETACHED_PROCESS).stdin(Stdio::piped()).stdout(Stdio::piped());
    let mut child = command.spawn().unwrap();
    writeln!(child.stdin.as_mut().unwrap(), r#"{{"jsonrpc":"2.0","id":1,"method":"ping"}}"#)
        .unwrap();
    let mut answer = String::new();
    BufReader::new(child.stdout.as_mut().unwrap()).read_line(&mut answer).unwrap();
    assert!(answer.contains(r#""id":1"#), "{answer}");
    child
}

/// A server ends with its input.
fn end(mut child: Child) {
    drop(child.stdin.take());
    child.wait().unwrap();
}
