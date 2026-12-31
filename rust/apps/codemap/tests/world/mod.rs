//! A project with everything around it that can count, and commands and servers in it.

#![allow(dead_code, reason = "no test needs all of it")]

use std::env;
use std::fs::{self, Permissions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use tempfile::TempDir;

/// A folder with a project in `app`, and the variables that count for it.
pub(crate) struct World {
    folder: TempDir,
    pub(crate) variables: Vec<(&'static str, String)>,
}

impl World {
    pub(crate) fn new(files: &[(&str, &str)]) -> Self {
        let world = Self { folder: tempfile::tempdir().unwrap(), variables: Vec::new() };
        world.write("home/.gitconfig", "[user]\nname = a\nemail = a@b\n");
        for (path, text) in files {
            world.write(path, text);
        }
        world
    }

    pub(crate) fn at(&self, path: &str) -> PathBuf {
        dunce::canonicalize(self.folder.path()).unwrap().join(path)
    }

    pub(crate) fn write(&self, path: &str, text: &str) {
        fs::create_dir_all(self.at(path).parent().unwrap()).unwrap();
        fs::write(self.at(path), text).unwrap();
    }

    pub(crate) fn command(&self, program: &str, folder: &str) -> Command {
        let mut command = Command::new(program);
        for (name, _) in env::vars_os() {
            if ["GIT_", "CODEMAP_"].iter().any(|start| name.to_string_lossy().starts_with(start)) {
                command.env_remove(name);
            }
        }
        command.current_dir(self.at(folder)).env("HOME", self.at("home"));
        command.env_remove("XDG_CONFIG_HOME").envs(self.variables.clone());
        command
    }

    pub(crate) fn git(&self, folder: &str, args: &[&str]) {
        let done = self.command("git", folder).args(args).output().unwrap();
        assert!(done.status.success(), "{args:?}: {done:?}");
    }

    /// From now on, every start of Git is a byte in the file that this gives.
    pub(crate) fn count_git(&mut self) -> PathBuf {
        let (path, starts) = (env::var("PATH").unwrap(), self.at("starts"));
        let count = format!("echo \"$*\" >> '{}'", starts.display());
        self.replace_git(&format!("{count}\nPATH='{path}' exec git \"$@\""));
        starts
    }

    /// From now on, Git keeps what it has to say to itself while this file is there.
    pub(crate) fn hold_git(&mut self) -> PathBuf {
        let (path, held) = (env::var("PATH").unwrap(), self.at("held"));
        let wait = format!("while [ -e '{}' ]; do sleep 0.01; done", held.display());
        self.replace_git(&format!(
            "said=$(mktemp)\nPATH='{path}' git \"$@\" > \"$said\"\ncode=$?\n{wait}\ncat \"$said\"\nrm \"$said\"\nexit $code"
        ));
        held
    }

    pub(crate) fn replace_git(&mut self, script: &str) {
        let path = env::var("PATH").unwrap();
        self.write("tools/git", &format!("#!/bin/sh\n{script}\n"));
        fs::set_permissions(self.at("tools/git"), Permissions::from_mode(0o755)).unwrap();
        self.variables.push(("PATH", format!("{}:{path}", self.at("tools").display())));
    }

    /// With a commit. Without one, nobody asks Git for the files.
    pub(crate) fn commit(&self) {
        self.git("app", &["init", "-q"]);
        self.git("app", &["add", "-A"]);
        self.git("app", &["commit", "-qm", "one"]);
    }

    pub(crate) fn serve(&self) -> Server {
        let mut command = self.command(env!("CARGO_BIN_EXE_codemap"), ".");
        let command = command.arg("--root").arg(self.at("app")).args(["mcp", "--no-watch"]);
        let command = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut process = command.spawn().unwrap();
        let input = process.stdin.take().unwrap();
        let output = BufReader::new(process.stdout.take().unwrap());
        Server { process, input, output }
    }

    /// What a command says. It remembers nothing.
    pub(crate) fn files(&self) -> String {
        self.forget();
        self.files_as_usual()
    }

    /// Without what the last look has written down.
    pub(crate) fn forget(&self) {
        drop(fs::remove_file(self.at("app/.codemap/index.db.seen")));
    }

    /// A command like any other.
    pub(crate) fn files_as_usual(&self) -> String {
        let mut command = self.command(env!("CARGO_BIN_EXE_codemap"), ".");
        let done = command.arg("--root").arg(self.at("app")).args(["query", "--json", FILES]);
        let files = String::from_utf8(done.output().unwrap().stdout).unwrap();
        files.trim_ascii().to_owned()
    }

    /// Asks, makes the change, and asks again. Gives both answers, and what a command
    /// says.
    pub(crate) fn around(&self, change: impl FnOnce()) -> [String; 3] {
        let mut server = self.serve();
        let mut before = String::new();
        // After the third one it has surely seen that nothing changes.
        for _ in 0..4 {
            before = server.files();
            thread::sleep(Duration::from_millis(30));
        }
        change();
        let after = server.files();
        [before, after, self.files()]
    }

    /// The change has to count, and the server has to see it.
    pub(crate) fn sees(&self, change: impl FnOnce()) {
        let [before, after, now] = self.around(change);
        assert_ne!(before, now, "the change says nothing");
        assert_eq!(after, now);
    }
}

pub(crate) const FILES: &str = "
    SELECT path, content_hash AS says FROM files
    UNION ALL SELECT file_path, source || ' ' || coalesce(resolved_path, '') FROM imports
    ORDER BY 1, 2";

pub(crate) struct Server {
    process: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Server {
    pub(crate) fn files(&mut self) -> String {
        self.ask();
        self.answer()
    }

    pub(crate) fn ask(&mut self) {
        let params = json!({ "name": "query", "arguments": { "sql": FILES } });
        let message =
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
        writeln!(self.input, "{message}").unwrap();
    }

    pub(crate) fn kill_its_runs(&self) {
        let server = self.process.id().to_string();
        drop(Command::new("pkill").args(["-KILL", "-P", &server]).status());
    }

    pub(crate) fn answer(&mut self) -> String {
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        reply["result"]["content"][0]["text"].as_str().unwrap().to_owned()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        drop(self.process.kill());
        drop(self.process.wait());
    }
}

pub(crate) const TWO: [(&str, &str); 2] =
    [("app/src/a.ts", "export const a = 1;\n"), ("app/src/b.ts", "export const b = 1;\n")];

/// How often `work` asks Git for all files.
pub(crate) fn looks_during(starts: &Path, work: impl FnOnce()) -> usize {
    let count = || {
        let starts = fs::read_to_string(starts).unwrap_or_default();
        starts.split('\n').filter(|start| start.starts_with("ls-files ")).count()
    };
    // What was written before is old then.
    thread::sleep(Duration::from_millis(30));
    let before = count();
    work();
    count() - before
}
