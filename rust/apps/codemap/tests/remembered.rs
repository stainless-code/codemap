//! A server remembers what its answers depended on. These are changes in unusual
//! places, one by one. `quick_answers.rs` makes the usual ones at random.

#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::env;
use std::fs::{self, File, Permissions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use tempfile::TempDir;

/// A folder with a project in `app`, and the variables that count for it.
struct World {
    folder: TempDir,
    variables: Vec<(&'static str, String)>,
}

impl World {
    fn new(files: &[(&str, &str)]) -> Self {
        let world = Self { folder: tempfile::tempdir().unwrap(), variables: Vec::new() };
        world.write("home/.gitconfig", "[user]\nname = a\nemail = a@b\n");
        for (path, text) in files {
            world.write(path, text);
        }
        world
    }

    fn at(&self, path: &str) -> PathBuf {
        dunce::canonicalize(self.folder.path()).unwrap().join(path)
    }

    fn write(&self, path: &str, text: &str) {
        fs::create_dir_all(self.at(path).parent().unwrap()).unwrap();
        fs::write(self.at(path), text).unwrap();
    }

    fn command(&self, program: &str, folder: &str) -> Command {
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

    fn git(&self, folder: &str, args: &[&str]) {
        let done = self.command("git", folder).args(args).output().unwrap();
        assert!(done.status.success(), "{args:?}: {done:?}");
    }

    /// From now on, every start of Git is a byte in the file that this gives.
    fn count_git(&mut self) -> PathBuf {
        let (path, starts) = (env::var("PATH").unwrap(), self.at("starts"));
        let count = format!("echo \"$*\" >> '{}'", starts.display());
        self.replace_git(&format!("{count}\nPATH='{path}' exec git \"$@\""));
        starts
    }

    /// From now on, Git keeps what it has to say to itself while this file is there.
    fn hold_git(&mut self) -> PathBuf {
        let (path, held) = (env::var("PATH").unwrap(), self.at("held"));
        let wait = format!("while [ -e '{}' ]; do sleep 0.01; done", held.display());
        self.replace_git(&format!(
            "said=$(mktemp)\nPATH='{path}' git \"$@\" > \"$said\"\ncode=$?\n{wait}\ncat \"$said\"\nrm \"$said\"\nexit $code"
        ));
        held
    }

    fn replace_git(&mut self, script: &str) {
        let path = env::var("PATH").unwrap();
        self.write("tools/git", &format!("#!/bin/sh\n{script}\n"));
        fs::set_permissions(self.at("tools/git"), Permissions::from_mode(0o755)).unwrap();
        self.variables.push(("PATH", format!("{}:{path}", self.at("tools").display())));
    }

    /// With a commit. Without one, nobody asks Git for the files.
    fn commit(&self) {
        self.git("app", &["init", "-q"]);
        self.git("app", &["add", "-A"]);
        self.git("app", &["commit", "-qm", "one"]);
    }

    fn serve(&self) -> Server {
        let mut command = self.command(env!("CARGO_BIN_EXE_codemap"), ".");
        let command = command.arg("--root").arg(self.at("app")).args(["mcp", "--no-watch"]);
        let command = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut process = command.spawn().unwrap();
        let input = process.stdin.take().unwrap();
        let output = BufReader::new(process.stdout.take().unwrap());
        Server { process, input, output }
    }

    /// What a command says. It remembers nothing.
    fn files(&self) -> String {
        let mut command = self.command(env!("CARGO_BIN_EXE_codemap"), ".");
        let done = command.arg("--root").arg(self.at("app")).args(["query", "--json", FILES]);
        let files = String::from_utf8(done.output().unwrap().stdout).unwrap();
        files.trim_ascii().to_owned()
    }

    /// Asks, makes the change, and asks again. Gives both answers, and what a command
    /// says.
    fn around(&self, change: impl FnOnce()) -> [String; 3] {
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
    fn sees(&self, change: impl FnOnce()) {
        let [before, after, now] = self.around(change);
        assert_ne!(before, now, "the change says nothing");
        assert_eq!(after, now);
    }
}

const FILES: &str = "
    SELECT path, content_hash AS says FROM files
    UNION ALL SELECT file_path, source || ' ' || coalesce(resolved_path, '') FROM imports
    ORDER BY 1, 2";

struct Server {
    process: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Server {
    fn files(&mut self) -> String {
        self.ask();
        self.answer()
    }

    fn ask(&mut self) {
        let params = json!({ "name": "query", "arguments": { "sql": FILES } });
        let message =
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
        writeln!(self.input, "{message}").unwrap();
    }

    fn kill_its_runs(&self) {
        let server = self.process.id().to_string();
        drop(Command::new("pkill").args(["-KILL", "-P", &server]).status());
    }

    fn answer(&mut self) -> String {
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

const TWO: [(&str, &str); 2] =
    [("app/src/a.ts", "export const a = 1;\n"), ("app/src/b.ts", "export const b = 1;\n")];

#[test]
fn a_file_that_was_left_out_is_rewritten() {
    let long = format!("{}\n", "var a=1;".repeat(4000));
    let world = World::new(&[TWO[0], ("app/src/bundle.js", &long)]);
    world.sees(|| world.write("app/src/bundle.js", "export const c = 1;\n"));
    // With a repository, too.
    let world = World::new(&[TWO[0], ("app/src/bundle.js", &long)]);
    world.commit();
    world.sees(|| world.write("app/src/bundle.js", "export const c = 1;\n"));
}

#[test]
fn a_name_only_begins_like_one_of_ours() {
    let world = World::new(&TWO);
    world.sees(|| world.write("app/.codemap/index.db.ts", "export const c = 1;\n"));
}

#[test]
fn the_settings_of_the_repository_include_others() {
    let world = World::new(&TWO);
    world.git(".", &["init", "-q"]);
    world.git(".", &["config", "include.path", "more"]);
    world.write(".git/more", "");
    world.write("ignored", "b.ts\n");
    let more = format!("[core]\nexcludesFile = {}\n", world.at("ignored").display());
    world.sees(|| world.write(".git/more", &more));
}

#[test]
fn only_variables_lead_to_the_repository() {
    let mut world = World::new(&TWO);
    world.git(".", &["init", "-q", "--bare", "elsewhere"]);
    let [git_dir, work_tree] = ["elsewhere", "."].map(|path| world.at(path));
    world.variables = vec![
        ("GIT_DIR", git_dir.to_str().unwrap().to_owned()),
        ("GIT_WORK_TREE", work_tree.to_str().unwrap().to_owned()),
    ];
    world.write(".gitignore", "nothing\n");
    world.sees(|| world.write(".gitignore", "b.ts\n"));
}

#[test]
fn a_variable_names_a_file_from_the_project_on() {
    let mut world = World::new(&TWO);
    world.git("app", &["init", "-q"]);
    world.variables = vec![("GIT_CONFIG_GLOBAL", "own".to_owned())];
    world.write("app/own", "");
    world.write("ignored", "b.ts\n");
    let own = format!("[core]\nexcludesFile = {}\n", world.at("ignored").display());
    world.sees(|| world.write("app/own", &own));
}

/// CI jobs, tests and sandboxes set this. Every program that writes to the null device
/// gives it another time.
#[test]
fn settings_in_the_null_device_never_change() {
    for (variable, setting) in [
        (Some("GIT_CONFIG_GLOBAL"), None),
        (Some("GIT_CONFIG_SYSTEM"), None),
        (None, Some("core.excludesFile")),
        (None, Some("include.path")),
    ] {
        let mut world = World::new(&TWO);
        world.git("app", &["init", "-q"]);
        if let Some(setting) = setting {
            world.git("app", &["config", setting, "/dev/null"]);
        }
        let starts = world.count_git();
        world.variables.extend(variable.map(|name| (name, "/dev/null".to_owned())));

        let mut server = world.serve();
        let mut ask = || {
            fs::write("/dev/null", "1").unwrap();
            server.files();
            thread::sleep(Duration::from_millis(30));
            fs::read(&starts).unwrap().len()
        };
        let first = ask();
        assert!(first > 0, "Git is counted");
        let second = ask();
        assert_eq!([ask(), ask(), ask()], [second; 3], "{variable:?} {setting:?}");
    }
}

/// How often `work` asks Git for all files.
fn looks_during(starts: &Path, work: impl FnOnce()) -> usize {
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

/// The server knows which file has changed. So only its run looks at the project, as a
/// command does.
#[test]
fn after_an_edit_a_server_looks_as_often_as_a_command() {
    let mut world = World::new(&TWO);
    world.commit();
    let starts = world.count_git();
    let mut server = world.serve();
    for _ in 0..4 {
        server.files();
        thread::sleep(Duration::from_millis(30));
    }
    world.write("app/src/a.ts", "export const other = 1;\n");
    let of_server = looks_during(&starts, || drop(server.files()));
    world.write("app/src/a.ts", "export const another = 1;\n");
    let of_command = looks_during(&starts, || drop(world.files()));
    assert!(of_command > 0);
    assert!(of_server <= of_command, "{of_server}, but {of_command} for a command");
}

/// The run has looked at everything, and tells the server.
#[test]
fn the_question_after_an_edit_only_compares() {
    let mut world = World::new(&TWO);
    world.commit();
    let starts = world.count_git();
    let mut server = world.serve();
    server.files();
    // An index that is new comes from another kind of run.
    server.files();
    for round in 0..3 {
        world.write(&format!("app/src/new{round}.ts"), "import './a';\n");
        thread::sleep(Duration::from_millis(30));
        assert!(server.files().contains(&format!("new{round}.ts")));
        assert_eq!(looks_during(&starts, || drop(server.files())), 0, "{round}");
    }
}

/// Each of these is only in one part of what a run hands over: the look before it, the
/// one after it, and the folders.
#[test]
fn what_changes_after_a_run_counts() {
    for (path, text) in [
        ("app/.git/info/exclude", "new.ts\n"),
        ("app/src/dist/made.ts", "export {};\n"),
        ("app/docs/first.ts", "export const first = 1;\n"),
    ] {
        let world = World::new(&TWO);
        world.write("app/docs/text.txt", "");
        world.write("app/src/dist/other.ts", "export {};\n");
        world.write("app/.gitignore", "dist\n");
        world.commit();
        let mut server = world.serve();
        server.files();
        server.files();
        world.write("app/src/a.ts", "import './dist/made';\n");
        world.write("app/src/new.ts", "");
        thread::sleep(Duration::from_millis(30));
        let before = server.files();
        assert_eq!(server.files(), before);
        world.write(path, text);
        let answer = server.files();
        assert_ne!(answer, before, "{path}");
        assert_eq!(answer, world.files(), "{path}");
    }
}

/// An index that is never up to date has each question start a run.
#[test]
fn an_import_with_a_strange_query_keeps_nothing_busy() {
    let mut world = World::new(&TWO);
    world.write("app/src/a.ts", "import './b.ts?one\u{2028}two!./other';\n");
    world.commit();
    let starts = world.count_git();
    let mut server = world.serve();
    for _ in 0..4 {
        server.files();
        thread::sleep(Duration::from_millis(30));
    }
    assert_eq!(looks_during(&starts, || drop(server.files())), 0);
    assert!(server.files().contains("src/b.ts\"}"), "it leads to the file");
}

/// Its folder stays the same.
#[test]
fn a_file_that_has_just_come_is_edited() {
    let world = World::new(&TWO);
    world.commit();
    let mut server = world.serve();
    server.files();
    server.files();
    for round in 0..3 {
        let file = format!("app/src/new{round}.ts");
        world.write(&file, "export const one = 1;\n");
        thread::sleep(Duration::from_millis(30));
        let before = server.files();
        // It has handed over what it looked at.
        assert_eq!(server.files(), before);
        world.write(&file, "export const two = 2;\n");
        let answer = server.files();
        assert_ne!(answer, before, "{round}");
        assert_eq!(answer, world.files(), "{round}");
    }
}

/// The second question comes while the run for the first one has looked already.
#[test]
fn a_run_from_before_an_edit_is_not_enough() {
    let mut world = World::new(&TWO);
    world.commit();
    let held = world.hold_git();
    let mut server = world.serve();
    server.files();
    server.files();
    thread::sleep(Duration::from_millis(30));
    world.write("app/src/a.ts", "export const other = 1;\n");
    fs::write(&held, "").unwrap();
    server.ask();
    thread::sleep(Duration::from_millis(700));
    world.write("app/src/b.ts", "export const later = 1;\n");
    server.ask();
    thread::sleep(Duration::from_millis(100));
    fs::remove_file(&held).unwrap();
    server.answer();
    let answer = server.answer();
    assert_eq!(answer, world.files());
}

/// While the run writes down what it has looked at, that can already be out of date.
/// A program that ends in the middle has nothing to tell.
#[test]
fn an_edit_right_after_an_answer_counts() {
    let world = World::new(&TWO);
    world.commit();
    let mut server = world.serve();
    server.files();
    for round in 0..40 {
        world.write("app/src/a.ts", &format!("export const a = {round};\n"));
        server.files();
        thread::sleep(Duration::from_millis(round % 20));
        match round % 4 {
            0 => world.write(&format!("app/src/in{round}.ts"), ""),
            1 => world.write(".gitignore", "nothing\n"),
            2 => world.write("app/.gitignore", &format!("in{}.ts\n", round - 2)),
            _ => {
                // Another run, which a person starts.
                world.write(&format!("app/src/by-hand{round}.ts"), "");
                world.files();
            }
        }
        if round % 3 == 0 {
            server.kill_its_runs();
        }
        let answer = server.files();
        assert_eq!(answer, world.files(), "round {round}");
        assert_eq!(server.files(), answer, "round {round}, once more");
    }
}

/// The run has nothing to do, so the index keeps the old time.
#[test]
fn a_file_that_was_written_as_it_was_starts_one_run() {
    let mut world = World::new(&TWO);
    world.commit();
    let starts = world.count_git();
    let mut server = world.serve();
    for _ in 0..4 {
        server.files();
        thread::sleep(Duration::from_millis(30));
    }
    world.write(TWO[0].0, TWO[0].1);
    assert!(looks_during(&starts, || drop(server.files())) > 0);
    assert_eq!(looks_during(&starts, || drop(server.files())), 0);
}

#[test]
fn questions_at_the_same_time_look_once() {
    let mut world = World::new(&TWO);
    world.git("app", &["init", "-q"]);
    world.files();
    let starts = world.count_git();
    let mut server = world.serve();
    let of_one = looks_during(&starts, || drop(server.files()));
    let mut server = world.serve();
    let of_six = looks_during(&starts, || {
        (0..6).for_each(|_| server.ask());
        let answers: Vec<String> = (0..6).map(|_| server.answer()).collect();
        assert!(answers.iter().all(|answer| *answer == answers[0]));
    });
    assert_eq!(of_six, of_one);
}

/// The variables of a server stay as they are, so only another one has new ones. It
/// finds the index of the first.
#[test]
fn another_server_has_settings_instead_of_the_null_device() {
    let mut world = World::new(&TWO);
    world.git("app", &["init", "-q"]);
    world.write("ignored", "b.ts\n");
    let own = format!("[core]\nexcludesFile = {}\n", world.at("ignored").display());
    world.write("own", &own);
    world.variables = vec![("GIT_CONFIG_GLOBAL", "/dev/null".to_owned())];
    let before = world.serve().files();
    world.variables = vec![("GIT_CONFIG_GLOBAL", world.at("own").display().to_string())];
    let after = world.serve().files();
    assert_ne!(after, before);
    assert_eq!(after, world.files());
}

#[test]
fn a_setting_leads_to_a_file_instead_of_the_null_device() {
    let world = World::new(&TWO);
    world.git("app", &["init", "-q"]);
    world.git("app", &["config", "core.excludesFile", "/dev/null"]);
    world.write("ignored", "b.ts\n");
    let ignored = world.at("ignored").display().to_string();
    world.sees(|| world.git("app", &["config", "core.excludesFile", &ignored]));
}

#[test]
fn the_config_has_the_same_size_and_time() {
    let world = World::new(&TWO);
    world.write("app/.codemap/config.json", r#"{ "include": ["src/a.ts"] }"#);
    world.sees(|| {
        let file = File::options().write(true).open(world.at("app/.codemap/config.json")).unwrap();
        let before = file.metadata().unwrap().modified().unwrap();
        (&file).write_all(br#"{ "include": ["src/b.ts"] }"#).unwrap();
        file.set_modified(before).unwrap();
    });
}

#[test]
fn a_config_imports_its_settings() {
    let world = World::new(&TWO);
    world.write(
        "app/.codemap/config.ts",
        "import { files } from './more/files.js';\nexport default { include: files };\n",
    );
    world.write("app/.codemap/more/files.js", "export { files } from '../last.js';\n");
    world.write("app/.codemap/last.js", "export const files = ['src/a.ts'];\n");
    world.write("app/.codemap/package.json", r#"{ "type": "module" }"#);
    world.sees(|| {
        world.write("app/.codemap/last.js", "export const files = ['src/b.ts'];\n");
    });
}

#[test]
fn a_folder_that_the_config_names_comes_later() {
    let world = World::new(&TWO);
    world.write("app/.codemap/config.json", r#"{ "include": ["src", "extra"] }"#);
    world.sees(|| world.write("app/extra/c.ts", "export const c = 1;\n"));
}
