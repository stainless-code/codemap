//! A server compares only times if nothing has changed since its last look. So
//! this changes all that an index depends on, in a random order, and asks at
//! once. Then the command answers the same question about the same files, and has
//! to say the same.
//!
//! `ROUNDS=20000 SEED=7 cargo test -p codemap --test quick_answers` goes on for
//! longer. A failure names the seed and the changes that led to it.

#![cfg(unix)]
#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs::{self, File, Permissions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::Duration;
use std::{env, thread};

use serde_json::{Value, json};
use tempfile::TempDir;

/// All that an index says about files, and where their imports lead.
const ROWS: &str = "
    SELECT 'file' AS kind, path AS a, content_hash AS b, language AS c FROM files
    UNION ALL SELECT 'symbol', file_path, name, line_start FROM symbols
    UNION ALL SELECT 'import', file_path, source, resolved_path FROM imports
    UNION ALL SELECT 'edge', from_path, to_path, '' FROM dependencies
    ORDER BY 1, 2, 3, 4";

const WORD: &str = "export";

/// Xorshift: the same seed gives the same changes.
struct Dice(u64);

impl Dice {
    fn roll(&mut self, sides: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % sides
    }

    fn pick<'a>(&mut self, from: &[&'a str]) -> &'a str {
        from[usize::try_from(self.roll(from.len() as u64)).unwrap()]
    }
}

struct World {
    folder: TempDir,
    starts_of_git: PathBuf,
    path: String,
    counter: u64,
    /// With settings that aren't in the project.
    options: &'static [&'static str],
    /// For commands. A server keeps its own.
    variables: Vec<(&'static str, PathBuf)>,
}

struct Server {
    process: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    id: u64,
}

impl Drop for Server {
    fn drop(&mut self) {
        drop(self.process.kill());
        drop(self.process.wait());
    }
}

const FOLDERS: [&str; 8] =
    ["src", "src/deep/er", "packages/one/src", "packages/two", "generated", "new", "dist", "later"];
const NAMES: [&str; 6] = ["a", "b", "c", "index", "util", "types"];

impl World {
    fn new(options: &'static [&'static str]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let top = dunce::canonicalize(folder.path()).unwrap();
        let tools = top.join("tools");
        fs::create_dir(&tools).unwrap();
        let path = env::var("PATH").unwrap();
        let starts_of_git = tools.join("starts");
        let program = tools.join("git");
        let script = format!(
            "#!/bin/sh\necho >> '{}'\nPATH='{path}' exec git \"$@\"\n",
            starts_of_git.display()
        );
        fs::write(&program, script).unwrap();
        fs::set_permissions(&program, Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{path}", tools.display());
        let world =
            Self { folder, starts_of_git, path, counter: 0, options, variables: Vec::new() };
        for (path, text) in [
            ("home/.gitconfig", "[user]\nname = a\nemail = a@b\n[init]\ndefaultBranch = main\n"),
            (
                "above/tsconfig.base.json",
                r#"{ "compilerOptions": { "paths": { "@/*": ["./app/src/*"] } } }"#,
            ),
            ("above/codemap.json", "{}"),
            ("above/shared/x.ts", "export const shared = 1;\n"),
            ("app/package.json", r#"{ "name": "app", "workspaces": ["packages/*"] }"#),
            (
                "app/tsconfig.json",
                r#"{ "extends": ["../above/tsconfig.base.json", "./.nuxt/tsconfig.json"] }"#,
            ),
            ("app/packages/one/package.json", r#"{ "name": "@me/one", "main": "./src/index.ts" }"#),
            ("app/packages/two/package.json", r#"{ "name": "two" }"#),
            ("app/.gitignore", "generated/\n.nuxt\n*.log\nnode_modules\n.codemap/index*\n"),
            ("app/.codemap/config.json", "{}"),
            (
                "app/src/a.ts",
                "import { b } from './b';\nimport '@/util';\nimport 'left';\nimport '@me/one';\nimport '../generated/a';\nimport '@s/scoped';\nexport const a = b;\n",
            ),
            ("app/src/b.ts", "import './deep/er/c';\nexport const b = 1;\n"),
            ("app/src/util.ts", "import 'two';\nimport '#alias';\nexport const util = 1;\n"),
            ("app/src/deep/er/c.ts", "import '../../a';\nexport const c = 1;\n"),
            ("app/packages/one/src/index.ts", "export const one = 1;\n"),
            ("app/packages/two/index.ts", "export const two = 1;\n"),
            (
                "app/node_modules/left/package.json",
                r#"{ "name": "left", "types": "./index.d.ts" }"#,
            ),
            ("app/node_modules/left/index.d.ts", "export {};\n"),
        ] {
            world.write(path, text);
        }
        world.git(&["init", "-q"]);
        world.git(&["add", "-A"]);
        world.git(&["commit", "-qm", "one"]);
        world.git(&["branch", "other"]);
        world
    }

    fn at(&self, path: &str) -> PathBuf {
        dunce::canonicalize(self.folder.path()).unwrap().join(path)
    }

    fn write(&self, path: &str, text: &str) {
        let path = self.at(path);
        // Something else can be in the way, which is a case of its own.
        if fs::create_dir_all(path.parent().unwrap()).is_ok() {
            drop(fs::write(path, text));
        }
    }

    fn command(&self, program: &str) -> Command {
        let mut command = Command::new(program);
        for (name, _) in env::vars_os() {
            let name = name.to_string_lossy().into_owned();
            if name.starts_with("GIT_") || name.starts_with("CODEMAP_") {
                command.env_remove(name);
            }
        }
        command.current_dir(self.at("app")).env("HOME", self.at("home"));
        command.env_remove("XDG_CONFIG_HOME").env("GIT_CONFIG_NOSYSTEM", "1");
        command.envs(self.variables.iter().map(|(name, value)| (name, value)));
        command
    }

    /// It may fail: there can be nothing to commit, or files in the way.
    fn git(&self, args: &[&str]) {
        drop(self.command("git").args(args).output().unwrap());
    }

    /// Without what the last look has written down. That stays for the next command.
    fn codemap(&self, args: &[&str]) -> String {
        let [seen, aside] = ["app/.codemap/index.db.seen", "seen"].map(|path| self.at(path));
        let has_moved = fs::rename(&seen, &aside).is_ok();
        let said = self.codemap_as_usual(args);
        if has_moved {
            drop(fs::rename(&aside, &seen));
        }
        said
    }

    fn codemap_as_usual(&self, args: &[&str]) -> String {
        let done = self
            .command(env!("CARGO_BIN_EXE_codemap"))
            .env("PATH", &self.path)
            .args(self.options)
            .args(args)
            .output()
            .unwrap();
        String::from_utf8(done.stdout).unwrap()
    }

    fn serve(&self, options: &[&str]) -> Server {
        let mut command = self.command(env!("CARGO_BIN_EXE_codemap"));
        command.env("PATH", &self.path).args(self.options).arg("mcp").args(options);
        let command = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut process = command.spawn().unwrap();
        let input = process.stdin.take().unwrap();
        let output = BufReader::new(process.stdout.take().unwrap());
        let mut server = Server { process, input, output, id: 0 };
        server.send("initialize", &json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } }));
        server
    }

    /// Changes something, and says what.
    #[expect(clippy::too_many_lines, reason = "one line for each kind of change")]
    fn change(&mut self, dice: &mut Dice) -> String {
        self.counter += 1;
        let n = self.counter;
        let folder = dice.pick(&FOLDERS);
        let name = dice.pick(&NAMES);
        let file = format!("app/{folder}/{name}.ts");
        let to = dice.pick(&[
            "./a",
            "./b",
            "../generated/a",
            "@/util",
            "left",
            "@me/one",
            "two",
            "@s/scoped",
            "../../above/shared/x",
            "./new/c",
        ]);
        let code = format!("import '{to}';\nexport const {name}{} = {n};\n", n % 5);
        match dice.roll(54) {
            0..=7 => {
                self.write(&file, &code);
                format!("write {file}")
            }
            8 | 9 => {
                // The same length and the same time as before.
                let path = self.at("app/src/b.ts");
                if let Ok(before) = fs::metadata(&path).and_then(|found| found.modified()) {
                    self.write("app/src/b.ts", &format!("export const b{} = 1;\n", n % 10));
                    let file = File::options().write(true).open(&path);
                    drop(file.and_then(|file| file.set_modified(before)));
                }
                "write b.ts and set its time back".to_owned()
            }
            10 | 11 => {
                self.write("app/next.log", &code);
                let to = self.at(&file);
                drop(fs::create_dir_all(to.parent().unwrap()));
                drop(fs::rename(self.at("app/next.log"), to));
                format!("replace {file}")
            }
            12 | 13 => {
                drop(fs::remove_file(self.at(&file)));
                format!("delete {file}")
            }
            14 => {
                drop(fs::rename(self.at(&file), self.at("app/src/moved.ts")));
                format!("rename {file}")
            }
            15 => {
                let other =
                    dice.pick(&["app/new", "app/src/deep", "app/later", "app/packages/two"]);
                let to =
                    dice.pick(&["app/later", "app/src/deep", "app/new", "app/node_modules/two"]);
                drop(fs::rename(self.at(other), self.at(to)));
                format!("rename {other} to {to}")
            }
            16 => {
                let gone = dice.pick(&["app/new", "app/later", "app/src/deep", "app/generated"]);
                drop(fs::remove_dir_all(self.at(gone)));
                format!("delete the folder {gone}")
            }
            17 => {
                drop(fs::create_dir_all(self.at(&format!("app/{folder}/empty"))));
                format!("an empty folder in {folder}")
            }
            18 => {
                self.write(&format!("app/{folder}/empty/z.ts"), &code);
                format!("a file in an empty folder in {folder}")
            }
            19 => {
                for index in 0..=dice.roll(80) {
                    self.write(&format!("app/new/many/{index}.ts"), &code);
                }
                "many files".to_owned()
            }
            20 => {
                drop(fs::remove_dir_all(self.at("app/new/many")));
                "many files are gone".to_owned()
            }
            21 | 22 => {
                let place = dice.pick(&[
                    "app/.gitignore",
                    "app/src/.gitignore",
                    "app/new/.gitignore",
                    "app/.git/info/exclude",
                    "home/.config/git/ignore",
                    "home/own-ignore",
                ]);
                let rule = dice.pick(&[
                    "generated/\nnode_modules\n",
                    "new\nnode_modules\n",
                    "a.ts\nnode_modules\n",
                    "node_modules\n",
                    "*\n",
                    "b.ts\n!a.ts\nnode_modules\n",
                ]);
                self.write(place, rule);
                format!("{place}: {rule:?}")
            }
            23 => {
                let value = dice.pick(&[
                    "",
                    "[core]\nexcludesFile = ~/own-ignore\n",
                    "[include]\npath = more\n",
                ]);
                self.write("home/.gitconfig", &format!("[user]\nname = a\nemail = a@b\n{value}"));
                self.write("home/more", dice.pick(&["", "[core]\nexcludesFile = ~/own-ignore\n"]));
                format!("the settings of Git: {value:?}")
            }
            24 => {
                self.git(&["add", "-A"]);
                "git add".to_owned()
            }
            25 => {
                self.git(&["add", "-f", "app/generated", "generated", "dist"]);
                "git add -f".to_owned()
            }
            26 | 27 => {
                self.git(&["add", "-A"]);
                self.git(&["commit", "-qm", "more", "--allow-empty"]);
                "git commit".to_owned()
            }
            28 | 29 => {
                let branch = dice.pick(&["main", "other", "HEAD~1"]);
                self.git(&["checkout", "-qf", branch]);
                format!("git checkout {branch}")
            }
            30 => {
                let args = dice.pick(&[
                    "pack-refs --all",
                    "reset -q --soft HEAD~1",
                    "stash -u",
                    "stash pop",
                    "gc -q",
                    "rm -rq --cached src",
                ]);
                self.git(&args.split(' ').collect::<Vec<_>>());
                format!("git {args}")
            }
            31 => {
                let package = dice.pick(&["left", "two", "@s/scoped", "@me/one"]);
                let place = dice.pick(&[
                    "app/node_modules",
                    "node_modules",
                    "app/packages/one/node_modules",
                    "above/nm",
                    "above/nm",
                ]);
                self.write(
                    &format!("{place}/{package}/package.json"),
                    &format!(r#"{{ "name": "{package}", "types": "./t{}.d.ts" }}"#, n % 2),
                );
                self.write(&format!("{place}/{package}/t{}.d.ts", n % 2), "export {};\n");
                format!("install {package} in {place}")
            }
            32 => {
                let gone = dice.pick(&[
                    "app/node_modules/left",
                    "app/node_modules/@s",
                    "node_modules",
                    "app/packages/one/node_modules",
                    "app/node_modules",
                ]);
                drop(fs::remove_dir_all(self.at(gone)));
                format!("remove {gone}")
            }
            33 | 34 => {
                let place = dice.pick(&[
                    "above/tsconfig.base.json",
                    "app/tsconfig.json",
                    "app/.nuxt/tsconfig.json",
                    "app/packages/one/tsconfig.json",
                    "tsconfig.json",
                ]);
                let target = dice.pick(&["src", "packages/two", "generated", "../app/src/deep/er"]);
                let extends = if place == "app/tsconfig.json" {
                    r#""extends": ["../above/tsconfig.base.json", "./.nuxt/tsconfig.json"], "#
                } else {
                    ""
                };
                self.write(place, &format!(r##"{{ {extends}"compilerOptions": {{ "paths": {{ "@/*": ["./{target}/*"], "#alias": ["./{target}/a"] }} }} }}"##));
                format!("{place} leads to {target}")
            }
            35 => {
                let gone = dice.pick(&[
                    "above/tsconfig.base.json",
                    "app/.nuxt",
                    "app/tsconfig.json",
                    "tsconfig.json",
                    "app/package.json",
                ]);
                drop(fs::remove_file(self.at(gone)));
                drop(fs::remove_dir_all(self.at(gone)));
                format!("delete {gone}")
            }
            36 => {
                let place = dice.pick(&[
                    "app/package.json",
                    "app/packages/two/package.json",
                    "app/generated/package.json",
                    "package.json",
                    "app/generated/in/package.json",
                ]);
                let text = dice.pick(&[
                    r#"{ "name": "app", "workspaces": ["packages/*"] }"#,
                    r#"{ "name": "two", "main": "./index.ts" }"#,
                    r##"{ "name": "other", "imports": { "#alias": "./src/b.ts" } }"##,
                ]);
                self.write(place, text);
                format!("{place}: {text}")
            }
            37 if n.is_multiple_of(2) => {
                let tag =
                    dice.pick(&["Signature: 8a477f597d28d172789f06886806bc55\n", "", "other"]);
                let place = dice.pick(&["generated", "new", "packages/two"]);
                self.write(&format!("app/{place}/CACHEDIR.TAG"), tag);
                format!("{place} is a cache: {tag:?}")
            }
            37 => {
                self.write(
                    "app/pnpm-workspace.yaml",
                    dice.pick(&["packages:\n  - 'packages/*'\n", "packages:\n  - 'new'\n", ""]),
                );
                "pnpm-workspace.yaml".to_owned()
            }
            38 | 39 => {
                let (link, to) = [
                    ("app/src/link.ts", "../generated/a.ts"),
                    ("app/linked", "src"),
                    ("app/tsconfig.json", "../above/tsconfig.base.json"),
                    ("app/src/b.ts", "a.ts"),
                    ("app/.nuxt", "../above"),
                    ("app/node_modules", "../above/nm"),
                    ("app/node_modules", "../above/nm"),
                    ("app/node_modules/two", "../packages/two"),
                ][usize::try_from(dice.roll(8)).unwrap()];
                drop(fs::remove_file(self.at(link)));
                if link == "app/node_modules" {
                    drop(fs::remove_dir_all(self.at(link)));
                }
                drop(symlink(to, self.at(link)));
                format!("link {link} to {to}")
            }
            40 => {
                // Whoever writes through the other name leaves no trace in the folder.
                drop(fs::hard_link(self.at("app/src/util.ts"), self.at("above/same.ts")));
                self.write("above/same.ts", &code);
                "write through another name".to_owned()
            }
            41 => {
                let (place, text) = [
                    (
                        "app/.codemap/config.json",
                        r#"{ "excludeDirNames": ["node_modules", "deep"] }"#,
                    ),
                    ("above/codemap.json", "{}"),
                    ("above/codemap.json", r#"{ "excludeDirNames": ["node_modules", "deep"] }"#),
                    ("app/.codemap/config.json", "{}"),
                    ("app/.codemap/own.ts", "export const own = 1;\n"),
                    // Which of them are folders can change later.
                    ("app/.codemap/config.json", r#"{ "include": ["src", "later", "new"] }"#),
                    ("app/.codemap/config.json", r#"{ "include": ["src", "later", "new"] }"#),
                ][usize::try_from(dice.roll(7)).unwrap()];
                if text.contains("later") {
                    drop(fs::remove_dir_all(self.at("app/later")));
                }
                self.write(place, text);
                format!("{place}: {text}")
            }
            42 => {
                drop(self.command("git").args(["init", "-q", "new/inner"]).output().unwrap());
                "a repository in the project".to_owned()
            }
            43 => {
                let mode = if n.is_multiple_of(2) { 0o000 } else { 0o644 };
                drop(fs::set_permissions(self.at(&file), Permissions::from_mode(mode)));
                format!("rights of {file}: {mode:o}")
            }
            44 => {
                let args = dice.pick(&[
                    "--full",
                    "--files src/a.ts",
                    "--files generated/a.ts",
                    "--files dist/a.ts",
                    "",
                ]);
                self.codemap(&args.split(' ').filter(|arg| !arg.is_empty()).collect::<Vec<_>>());
                format!("codemap {args}")
            }
            45 | 46 => {
                // Files with such long lines are left out.
                let line = "var a=1;".repeat(if dice.roll(2) == 0 { 4000 } else { 1 });
                self.write("app/src/bundle.js", &format!("{line}\nimport '{to}';\n"));
                format!("a line with {} bytes in bundle.js", line.len())
            }
            47 => {
                let gone = dice.pick(&[
                    "home/.config/git/ignore",
                    "home/.config/git",
                    "home/.gitconfig",
                    "app/.git/info/exclude",
                    "app/.gitignore",
                    "app/.codemap/config.json",
                ]);
                drop(fs::remove_file(self.at(gone)));
                drop(fs::remove_dir_all(self.at(gone)));
                format!("delete {gone}")
            }
            48 => {
                // Not ours, although they begin like it.
                let name = dice.pick(&["index.db.ts", "index.lock.ts", ".gitignore.ts"]);
                self.write(&format!("app/.codemap/{name}"), &code);
                format!("write .codemap/{name}")
            }
            49 => {
                drop(fs::remove_file(self.at("app/.codemap/index.db.ts")));
                "delete .codemap/index.db.ts".to_owned()
            }
            50 | 51 => {
                let (from, to) = if self.at("app/.git").exists() {
                    ("app/.git", "git")
                } else {
                    ("git", "app/.git")
                };
                drop(fs::rename(self.at(from), self.at(to)));
                format!("rename {from} to {to}")
            }
            52 => {
                let path = format!("app/.codemap/recipes/{name}.md");
                if n.is_multiple_of(4) {
                    drop(fs::remove_file(self.at(&path)));
                } else {
                    self.write(&path, &code);
                }
                format!("write or delete {path}")
            }
            _ => {
                drop(fs::remove_file(self.at("app/.codemap/index.db")));
                drop(fs::remove_file(self.at("app/.codemap/index.db-wal")));
                "no index".to_owned()
            }
        }
    }
}

impl Server {
    fn send(&mut self, method: &str, params: &Value) -> Value {
        self.id += 1;
        let message =
            json!({ "jsonrpc": "2.0", "id": self.id, "method": method, "params": params });
        writeln!(self.input, "{message}").unwrap();
        loop {
            let mut line = String::new();
            assert!(self.output.read_line(&mut line).unwrap() > 0, "the server is gone");
            let answer: Value = serde_json::from_str(&line).unwrap();
            if answer["id"] == self.id {
                return answer;
            }
        }
    }

    fn rows(&mut self) -> String {
        let question = json!({ "name": "query", "arguments": { "sql": ROWS } });
        let answer = self.send("tools/call", &question);
        answer["result"]["content"][0]["text"].as_str().unwrap_or_default().to_owned()
    }

    /// Where files have a word that is no name, of the files that Git lists.
    fn places(&mut self) -> String {
        let question = json!({ "name": "show", "arguments": { "name": WORD } });
        let answer = self.send("tools/call", &question);
        let text = answer["result"]["content"][0]["text"].as_str().unwrap_or_default();
        let found: Value = serde_json::from_str(text).unwrap();
        found["note"].as_str().unwrap_or_default().to_owned()
    }
}

/// Files change and branches come and go while the server answers. What it says
/// then can be right or not a moment later, but it must not remember it for longer.
fn change_meanwhile(world: &World, dice: &mut Dice, server: &mut Server) -> String {
    let (branch, count) = (dice.pick(&["main", "other"]), 20 + dice.roll(200));
    thread::scope(|scope| {
        let work = scope.spawn(|| {
            for index in 0..count {
                let folder = FOLDERS[usize::try_from(index % 7).unwrap()];
                world.write(&format!("app/{folder}/a.ts"), &format!("export const a = {index};\n"));
                if index == count / 2 {
                    world.git(&["checkout", "-qf", branch]);
                }
            }
        });
        while !work.is_finished() {
            server.rows();
        }
    });
    format!("{count} changes and git checkout {branch} while the server answers")
}

/// Gives how often the server answered without asking Git.
fn go(seed: u64, rounds: u64, settings: &'static [&'static str], options: &[&str]) -> u64 {
    let mut dice = Dice(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1);
    let mut world = World::new(settings);
    let mut server = world.serve(options);
    server.rows();
    let mut quick = 0;
    let mut last: Vec<String> = Vec::new();
    for round in 0..rounds {
        // Sometimes the server has time to look, and sometimes not.
        thread::sleep(Duration::from_millis(
            [0, 0, 1, 5, 20, 60, 400][usize::try_from(dice.roll(7)).unwrap()],
        ));
        if dice.roll(3) > 0 {
            fs::write(&world.starts_of_git, "").unwrap();
            server.rows();
            quick += u64::from(fs::read(&world.starts_of_git).unwrap().is_empty());
        }
        for _ in 0..=dice.roll(2) {
            last.push(world.change(&mut dice));
        }
        if dice.roll(12) == 0 {
            last.push(change_meanwhile(&world, &mut dice, &mut server));
        }
        let answer = server.rows();
        let expected = world.codemap(&["query", "--json", ROWS]);
        assert!(
            answer.trim_ascii() == expected.trim_ascii(),
            "seed {seed}, round {round}, {options:?}\nchanges: {:#?}\nserver:  {answer}\ncommand: {expected}",
            &last[last.len().saturating_sub(8)..]
        );
        if dice.roll(3) == 0 {
            let places = server.places();
            let expected = world.codemap(&["show", "--json", WORD]);
            let expected: Value = serde_json::from_str(&expected).unwrap();
            let expected = expected["error"].as_str().unwrap();
            assert!(
                if places.is_empty() {
                    !expected.contains("of code ha")
                } else {
                    expected.contains(&places)
                },
                "seed {seed}, round {round}, {options:?}\nchanges: {:#?}\nserver:  {places}\ncommand: {expected}",
                &last[last.len().saturating_sub(8)..]
            );
        }
    }
    quick
}

/// The same with commands, which can have other variables each time. Gives how many
/// didn't start Git.
fn go_by_command(seed: u64, rounds: u64) -> u64 {
    let mut dice = Dice(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1);
    let mut world = World::new(&[]);
    world.write("home/other-rules", "[core]\nexcludesFile = ~/ignored\n");
    world.write("home/ignored", "b.ts\n");
    world.write("other-home/.gitconfig", "[core]\nexcludesFile = ~/ignored\n");
    world.write("other-home/ignored", "util.ts\n");
    let environments = [
        Vec::new(),
        Vec::new(),
        vec![("GIT_CONFIG_GLOBAL", world.at("home/other-rules"))],
        vec![("HOME", world.at("other-home"))],
    ];
    let mut quick = 0;
    let mut last: Vec<String> = Vec::new();
    for round in 0..rounds {
        thread::sleep(Duration::from_millis(
            [0, 5, 20, 60][usize::try_from(dice.roll(4)).unwrap()],
        ));
        if dice.roll(3) == 0 {
            let which = usize::try_from(dice.roll(4)).unwrap();
            world.variables.clone_from(&environments[which]);
            last.push(format!("environment {which}"));
        }
        // Often several commands follow each other.
        for _ in 0..dice.roll(3) {
            last.push(world.change(&mut dice));
        }
        for _ in 0..=dice.roll(3) {
            fs::write(&world.starts_of_git, "").unwrap();
            let answer = world.codemap_as_usual(&["query", "--json", ROWS]);
            quick += u64::from(fs::read(&world.starts_of_git).unwrap().is_empty());
            let expected = world.codemap(&["query", "--json", ROWS]);
            assert!(
                answer == expected,
                "seed {seed}, round {round}, by command\nchanges: {:#?}\ncommand: {answer}\nwithout: {expected}",
                &last[last.len().saturating_sub(8)..]
            );
        }
    }
    quick
}

#[test]
fn a_quick_command_is_right_too() {
    let number = |name, usual| env::var(name).map_or(usual, |given| given.parse().unwrap());
    let (seed, rounds) = (number("SEED", 1), number("ROUNDS", 40));
    let quick: Vec<u64> = thread::scope(|scope| {
        let runs = [seed, seed + 1].map(|seed| scope.spawn(move || go_by_command(seed, rounds)));
        runs.into_iter().map(|run| run.join().unwrap()).collect()
    });
    println!("commands without Git: {quick:?} in {rounds} rounds");
    assert!(quick.iter().all(|quick| *quick > 0), "{quick:?}");
}

#[test]
fn a_quick_answer_is_the_right_one() {
    let number = |name, usual| env::var(name).map_or(usual, |given| given.parse().unwrap());
    let (seed, rounds) = (number("SEED", 1), number("ROUNDS", 40));
    let quick: Vec<u64> = thread::scope(|scope| {
        let runs = [
            (seed, &[][..], &[][..]),
            (seed + 1, &[], &["--no-watch"]),
            (seed + 2, &["--config", "../above/codemap.json"], &[]),
        ];
        let runs: Vec<_> = runs
            .map(|(seed, settings, options)| {
                scope.spawn(move || go(seed, rounds, settings, options))
            })
            .into();
        runs.into_iter().map(|run| run.join().unwrap()).collect()
    });
    println!("quick answers: {quick:?} of {rounds} rounds");
    assert!(quick.iter().all(|quick| *quick > 0), "{quick:?}");
}
