//! Windows opens a window for a program whose caller has no console, and sends
//! Ctrl+C to everything in one console.
//!
//! What needs a console or a window is ignored without `--ignored`, and has a step
//! of its own in `rust.yml`: a window can flash, and a fault there can hang.

#![cfg(windows)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use tempfile::TempDir;

const CODEMAP: &str = env!("CARGO_BIN_EXE_codemap");
/// As an editor starts a server.
const DETACHED_PROCESS: u32 = 0x8;
/// A console of its own that nobody sees.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// The script itself waits for 53 s at most.
const LONGEST_SCRIPT: Duration = Duration::from_secs(80);
const LONGEST_ANSWER: Duration = Duration::from_secs(20);

/// Nothing outlives its test, however that ends.
struct Started(Child);

impl Started {
    /// Nothing if it still runs then.
    fn ends_within(&mut self, longest: Duration) -> Option<ExitStatus> {
        let until = Instant::now() + longest;
        loop {
            let ended = self.0.try_wait().unwrap();
            if ended.is_some() || Instant::now() > until {
                return ended;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for Started {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None)) {
            end_all(self.0.id());
        }
    }
}

/// Also what it has started.
fn end_all(id: u32) {
    let mut end = Command::new("taskkill");
    end.args(["/T", "/F", "/PID", &id.to_string()]).creation_flags(CREATE_NO_WINDOW);
    drop(end.output());
}

/// Exit code, stdout and stderr, both through pipes.
fn output_of(command: &mut Command) -> (Option<i32>, [String; 2]) {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let child = command.spawn().unwrap();
    let id = child.id();
    let (send, ended) = mpsc::channel();
    thread::spawn(move || drop(send.send(child.wait_with_output())));
    let Ok(done) = ended.recv_timeout(LONGEST_ANSWER) else {
        end_all(id);
        panic!("it doesn't end, or its pipes stay open");
    };
    let done = done.unwrap();
    let said = [done.stdout, done.stderr].map(|said| String::from_utf8(said).unwrap());
    (done.status.code(), said)
}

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

    /// What the script says, and whether it did its task.
    fn script(&self, task: &str, variables: &[(&str, &str)]) -> (bool, String) {
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/console.ps1");
        // A program that is left could keep a pipe open, but not a file.
        let report = self.path(&format!("{task}.txt"));
        let output = File::create(&report).unwrap();
        let mut command = self.command("powershell");
        command
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script])
            .arg(task)
            .envs(variables.iter().copied())
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(output.try_clone().unwrap())
            .stderr(output);
        let mut started = Started(command.spawn().unwrap());
        let ended = started.ends_within(LONGEST_SCRIPT);
        let mut said = String::from_utf8_lossy(&fs::read(&report).unwrap()).into_owned();
        if ended.is_none() {
            said.push_str("(the script didn't end)");
        }
        (ended.is_some_and(|status| status.success()), said)
    }

    /// What happened, once both have ended.
    #[track_caller]
    fn press_ctrl_c(&self, args: &str, child: &str) -> String {
        let args = format!("--root \"{}\" {args}", self.root());
        let (is_done, said) = self.script(
            "ctrl-c",
            &[("CONSOLE_PROGRAM", CODEMAP), ("CONSOLE_ARGUMENTS", &args), ("CONSOLE_CHILD", child)],
        );
        let has_ended = |name: &str| said.contains(&format!("after Ctrl+C, {name} ended"));
        assert!(is_done && has_ended("codemap") && has_ended("child"), "{said}");
        said
    }

    fn windows(&self) -> BTreeSet<String> {
        let (is_done, said) = self.script("windows", &[]);
        assert!(is_done, "{said}");
        let windows = said.split('\n').filter_map(|line| line.strip_prefix("window "));
        windows.map(|window| window.trim_ascii().to_owned()).collect()
    }
}

#[test]
#[ignore = "needs a console, see rust.yml"]
fn ctrl_c_reaches_a_pinned_version() {
    println!("{}", Project::pinned().press_ctrl_c("mcp --no-watch", "codemap.exe"));
}

#[test]
#[ignore = "needs a console, see rust.yml"]
fn ctrl_c_reaches_a_config_that_never_ends() {
    let project = Project::new();
    let endless =
        "setInterval(() => {}, 1000);\nawait new Promise(() => {});\nexport default {};\n";
    fs::write(project.path("project/.codemap/config.js"), endless).unwrap();
    println!("{}", project.press_ctrl_c("--full", "node.exe"));
}

#[test]
fn the_output_of_a_pinned_version_arrives() {
    let project = Project::pinned();
    for flags in [0, CREATE_NO_WINDOW, DETACHED_PROCESS] {
        let run = |args: &[&str]| {
            let mut command = project.command(CODEMAP);
            command.args(["--root", &project.root()]).args(args).creation_flags(flags);
            output_of(&mut command)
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
#[ignore = "opens a window, see rust.yml"]
fn a_pinned_server_of_an_editor_opens_no_window() {
    let project = Project::pinned();
    let mut seen = Vec::new();
    // Other programs open windows, too. One of the server is there each time.
    let has_window = (0..3).all(|_| {
        let of_server = windows_of_a_server(&project);
        let is_there = !of_server.is_empty();
        seen.push(of_server);
        is_there
    });
    println!("windows that came and went with the server: {seen:?}");
    assert!(!has_window, "the server opens a window: {seen:?}");

    // Without this, the test could pass where nothing ever has a window. `ping` is
    // started by a program without a console that doesn't ask for no window, and
    // it ends by itself.
    let before = project.windows();
    let mut other = project.command("cmd");
    other.args(["/c", "ping", "-n", "30", "127.0.0.1"]).creation_flags(DETACHED_PROCESS);
    other.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let _other = Started(other.spawn().unwrap());
    let until = Instant::now() + Duration::from_secs(20);
    let opened = loop {
        let opened = project.windows().difference(&before).count();
        if opened > 0 || Instant::now() > until {
            break opened;
        }
    };

    assert!(opened > 0, "`ping` has no window here either, so this machine proves nothing");
}

/// The windows that are there only while a server runs.
fn windows_of_a_server(project: &Project) -> Vec<String> {
    let before = project.windows();
    let mut server = project.command(CODEMAP);
    server.args(["--root", &project.root(), "mcp", "--no-watch"]).stderr(Stdio::null());
    let mut server = answering(&mut server);
    // A window can take a moment.
    thread::sleep(Duration::from_secs(3));
    let during = project.windows();
    drop(server.0.stdin.take());
    assert!(server.ends_within(LONGEST_ANSWER).is_some(), "it doesn't end with its input");
    let new: Vec<String> = during.difference(&before).cloned().collect();
    if new.is_empty() {
        return new;
    }
    // It can also take a moment to go.
    thread::sleep(Duration::from_secs(2));
    let after = project.windows();
    new.into_iter().filter(|window| !after.contains(window)).collect()
}

/// A server without a console that has answered once.
fn answering(command: &mut Command) -> Started {
    command.creation_flags(DETACHED_PROCESS).stdin(Stdio::piped()).stdout(Stdio::piped());
    let mut server = Started(command.spawn().unwrap());
    let input = server.0.stdin.as_mut().unwrap();
    writeln!(input, r#"{{"jsonrpc":"2.0","id":1,"method":"ping"}}"#).unwrap();
    let output = server.0.stdout.take().unwrap();
    let (send, answers) = mpsc::channel();
    thread::spawn(move || {
        let mut output = BufReader::new(output);
        let mut answer = String::new();
        drop(output.read_line(&mut answer));
        drop(send.send(answer));
        // A closed pipe would be a reason for the server to end.
        drop(io::copy(&mut output, &mut io::sink()));
    });
    let answer = answers.recv_timeout(LONGEST_ANSWER).unwrap_or_default();
    assert!(answer.contains(r#""id":1"#), "no answer from the server: {answer:?}");
    server
}
