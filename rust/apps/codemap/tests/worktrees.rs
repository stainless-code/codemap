//! One server answers for all worktrees of its repository.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

/// Without what a hook, or the person who runs the tests, has set.
fn command(program: &str, folder: &Path) -> Command {
    let mut command = Command::new(program);
    command.current_dir(folder);
    for (name, _) in std::env::vars_os() {
        if ["GIT_", "CODEMAP_"].iter().any(|start| name.to_string_lossy().starts_with(start)) {
            command.env_remove(name);
        }
    }
    command
}

fn git(folder: &Path, args: &[&str]) {
    let author = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
    let done = command("git", folder).args(author).args(args).output().unwrap();
    assert!(done.status.success(), "{args:?}: {done:?}");
}

/// On Windows, that has to wait until no program runs in there any more.
fn rename(from: &Path, to: &Path) {
    let end = Instant::now() + Duration::from_secs(10);
    while let Err(error) = fs::rename(from, to) {
        assert!(cfg!(windows) && Instant::now() < end, "{error}");
        thread::sleep(Duration::from_millis(50));
    }
}

fn write(folder: &Path, path: &str, text: &str) {
    fs::create_dir_all(folder.join(path).parent().unwrap()).unwrap();
    fs::write(folder.join(path), text).unwrap();
}

/// Asks again for some seconds, as a person would.
fn soon(mut is_so: impl FnMut() -> bool) -> bool {
    (0..100).any(|_| {
        thread::sleep(Duration::from_millis(50));
        is_so()
    })
}

/// A repository in `main`, with a worktree in `other` that has a function of its own.
struct Repository {
    folder: TempDir,
}

impl Repository {
    fn new() -> Self {
        let repository = Self { folder: tempfile::tempdir().unwrap() };
        let main = repository.folder.path().join("main");
        write(&main, "src/a.ts", "export function both() { return 1; }\n");
        write(&main, "packages/one/b.ts", "export function inOne() { return 1; }\n");
        write(&main, ".gitignore", "/inside/\n");
        git(&main, &["init", "-q", "-b", "main"]);
        git(&main, &["add", "-A"]);
        git(&main, &["commit", "-qm", "one"]);
        repository.add("other");
        repository
    }

    fn at(&self, path: &str) -> PathBuf {
        let folder = dunce::canonicalize(self.folder.path()).unwrap();
        path.split('/').fold(folder, |folder, name| folder.join(name))
    }

    /// Its function is called `in` and the last part of the path.
    fn add(&self, path: &str) {
        let place = self.at(path);
        let name = path.rsplit('/').next().unwrap();
        git(&self.at("main"), &["worktree", "add", "-q", "-b", name, place.to_str().unwrap()]);
        write(&place, "src/own.ts", &format!("export function in_{name}() {{ return 2; }}\n"));
    }

    /// Gives whether Git could do it. If a run is just writing there, Git leaves the
    /// rest, and a person has to delete that. Then the run has to end soon.
    fn remove(&self, path: &str) -> bool {
        let place = self.at(path);
        let args = ["worktree", "remove", "--force", place.to_str().unwrap()];
        let done = command("git", &self.at("main")).args(args).output().unwrap();
        if !done.status.success() {
            let lock = place.join(".codemap/index.lock");
            assert!(soon(|| !lock.exists()), "the run goes on: {done:?}");
            // Windows keeps the folder in which a program was started, but empty.
            let is_empty =
                || fs::read_dir(&place).map_or(true, |mut inside| inside.next().is_none());
            let is_free = soon(|| {
                drop(fs::remove_dir_all(&place));
                is_empty()
            });
            assert!(is_free, "something keeps a file there: {done:?}");
        }
        done.status.success()
    }

    fn text(&self, path: &str) -> String {
        self.at(path).to_str().unwrap().to_owned()
    }
}

struct Server {
    process: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    asked: u32,
}

/// The blocks of an answer, or its error.
type Said = Result<Vec<String>, String>;

impl Server {
    fn start(root: &Path) -> Self {
        Self::start_with(root, &[])
    }

    fn start_with(root: &Path, options: &[&str]) -> Self {
        let mut process = command(env!("CARGO_BIN_EXE_codemap"), root)
            .args(["--root", root.to_str().unwrap()])
            .args(options)
            .arg("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(fs::File::create(root.join("../log")).unwrap())
            .spawn()
            .unwrap();
        let input = process.stdin.take().unwrap();
        let output = BufReader::new(process.stdout.take().unwrap());
        Self { process, input, output, asked: 0 }
    }

    fn send(&mut self, method: &str, params: &Value) -> Value {
        self.asked += 1;
        let message =
            json!({ "jsonrpc": "2.0", "id": self.asked, "method": method, "params": params });
        writeln!(self.input, "{message}").unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn ask(&mut self, tool: &str, arguments: &Value) -> Said {
        let reply = self.send("tools/call", &json!({ "name": tool, "arguments": arguments }));
        let content = reply["result"]["content"].as_array().unwrap();
        let mut texts: Vec<String> =
            content.iter().map(|block| block["text"].as_str().unwrap().to_owned()).collect();
        if reply["result"]["isError"] == true { Err(texts.remove(0)) } else { Ok(texts) }
    }

    /// Whether `show` finds a function with this name, and what is said about the
    /// worktree.
    fn finds(&mut self, name: &str, more: &Value) -> (bool, Option<String>) {
        let mut arguments = json!({ "name": name });
        arguments.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let said = self.ask("show", &arguments).unwrap();
        (said[0].contains("\"line_start\""), worktree(&said))
    }
}

fn worktree(said: &[String]) -> Option<String> {
    said.iter().find_map(|text| text.strip_prefix("@codemap/worktree\n")).map(str::to_owned)
}

impl Drop for Server {
    fn drop(&mut self) {
        drop(self.process.kill());
        drop(self.process.wait());
    }
}

#[test]
fn an_answer_is_about_the_worktree_that_is_named_or_has_the_path() {
    let repository = Repository::new();
    let (main, other) = (repository.at("main"), repository.text("other"));
    let mut server = Server::start(&main);
    let own = (true, None);
    let elsewhere = (true, Some(other.clone()));
    assert_eq!(server.finds("in_other", &json!({})), (false, None));
    assert_eq!(server.finds("in_other", &json!({ "root": other })), elsewhere);
    assert_eq!(server.finds("in_other", &json!({ "root": format!("{other}/src") })), elsewhere);
    assert_eq!(
        server.finds("in_other", &json!({ "in": format!("{other}/src/own.ts") })),
        elsewhere
    );
    assert_eq!(server.finds("both", &json!({ "in": repository.text("main/src") })), own);
    assert_eq!(server.finds("both", &json!({ "root": repository.text("main") })), own);

    // An edit there is in the next answer.
    write(Path::new(&other), "src/later.ts", "export function later() {}\n");
    assert_eq!(server.finds("later", &json!({ "root": other })), elsewhere);
    assert_eq!(server.finds("later", &json!({})), (false, None));

    let file = format!("{other}/src/own.ts");
    let said = server.ask("affected", &json!({ "paths": [file] })).unwrap();
    assert_eq!(worktree(&said), Some(other.clone()), "{said:?}");
    let said = server.ask("query", &json!({ "sql": "SELECT path FROM files", "root": other }));
    let said = said.unwrap();
    assert!(said[0].contains("src/later.ts"), "{said:?}");
    assert_eq!(worktree(&said), Some(other.clone()));
    let params = json!({ "path_prefix": format!("{other}/src/") });
    let said = server.ask("query_recipe", &json!({ "recipe": "files-largest", "params": params }));
    if let Ok(said) = said {
        assert_eq!(worktree(&said), Some(other.clone()), "{said:?}");
    }

    let uri = format!("codemap://files/{file}");
    let read = server.send("resources/read", &json!({ "uri": uri }));
    let text = read["result"]["contents"][0]["text"].as_str().unwrap();
    let found: Value = serde_json::from_str(text).unwrap();
    assert_eq!(found["worktree"], other.as_str(), "{text}");
}

#[test]
fn every_tool_takes_a_worktree() {
    let repository = Repository::new();
    let mut server = Server::start(&repository.at("main"));
    let listed = server.send("tools/list", &json!({}));
    for tool in listed["result"]["tools"].as_array().unwrap() {
        assert_eq!(tool["inputSchema"]["properties"]["root"]["type"], "string", "{tool}");
    }
}

#[test]
fn only_worktrees_that_git_lists() {
    let repository = Repository::new();
    let main = repository.at("main");
    let foreign = repository.at("foreign");
    write(&foreign, "a.ts", "export const a = 1;\n");
    git(&foreign, &["init", "-q", "-b", "main"]);
    // Anybody can write a file that leads to a repository.
    let forged = repository.at("forged");
    write(&forged, "a.ts", "export const a = 1;\n");
    fs::copy(repository.at("other/.git"), forged.join(".git")).unwrap();
    let mut server = Server::start(&main);
    for (root, reason) in [
        (repository.text("foreign"), "isn't a worktree of the repository"),
        (repository.text("forged"), "Git looks for the worktree"),
        (repository.text(""), "belongs to no worktree"),
        (repository.text("nothing"), "there is no folder"),
        ("src".to_owned(), "needs the full path"),
    ] {
        let said = server.ask("show", &json!({ "name": "a", "root": root })).unwrap_err();
        assert!(said.contains(reason), "{root}: {said}");
    }
    for place in ["foreign", "forged"] {
        let file = repository.at(place).join("a.ts");
        let said = server.ask("show", &json!({ "name": "a", "in": file })).unwrap_err();
        assert!(said.contains("belongs to another checkout"), "{place}: {said}");
        assert!(!repository.at(place).join(".codemap").exists(), "{place}");
    }
    let paths = [repository.at("main/src/a.ts"), repository.at("other/src/own.ts")];
    let said = server.ask("affected", &json!({ "paths": paths })).unwrap_err();
    assert!(said.contains("are in two worktrees"), "{said}");
    let said = server.ask("show", &json!({ "name": "a", "in": "../other/src" })).unwrap_err();
    assert!(said.contains(r#"add \"root\""#), "{said}");
}

#[test]
fn apply_writes_only_where_somebody_says_so() {
    let repository = Repository::new();
    let other = repository.text("other");
    let mut server = Server::start(&repository.at("main"));
    let row = |path: &str| json!([{ "file_path": path, "line_start": 1, "before_pattern": "both", "after_pattern": "all" }]);
    let read = |place: &str| fs::read_to_string(repository.at(place).join("src/a.ts")).unwrap();
    let full = format!("{other}/src/a.ts");
    let said = server.ask("apply", &json!({ "rows": row(&full), "yes": true })).unwrap_err();
    let argument = json!({ "error": format!("\"root\": {}", json!(other)) }).to_string();
    let argument = argument.strip_prefix("{\"error\":\"").unwrap().strip_suffix("\"}").unwrap();
    assert!(said.contains(argument), "{said}");
    assert!(read("other").contains("both"));

    let arguments = json!({ "rows": row("src/a.ts"), "yes": true, "root": other });
    let said = server.ask("apply", &arguments).unwrap();
    assert_eq!(worktree(&said), Some(other));
    assert!(read("other").contains("all()"), "{said:?}");
    assert!(read("main").contains("both()"), "{said:?}");
}

#[test]
fn move_writes_only_where_somebody_says_so() {
    let repository = Repository::new();
    let other = repository.text("other");
    let mut server = Server::start(&repository.at("main"));
    let is_there = |path: &str| repository.at(path).exists();
    let full = format!("{other}/src/a.ts");
    let new = format!("{other}/src/b.ts");
    let arguments = json!({ "from": full, "to": new, "yes": true });
    let said = server.ask("move", &arguments).unwrap_err();
    assert!(said.contains("`move` writes only there if you name it"), "{said}");
    for (from, to, root) in [
        ("src/a.ts", "../other/src/b.ts", None),
        ("src/a.ts", &*format!("{other}/src/b.ts"), None),
        (&*full, "src/b.ts", None),
        (&*repository.text("main/src/a.ts"), "src/b.ts", Some(&*other)),
    ] {
        let mut arguments = json!({ "from": from, "to": to, "yes": true });
        if let Some(root) = root {
            arguments["root"] = root.into();
        }
        let said = server.ask("move", &arguments).unwrap_err();
        assert!(said.contains("are in two worktrees"), "{from} {to}: {said}");
    }
    assert!(is_there("other/src/a.ts") && is_there("main/src/a.ts"));

    let arguments = json!({ "from": "src/a.ts", "to": "src/b.ts", "yes": true, "root": other });
    let said = server.ask("move", &arguments).unwrap();
    assert_eq!(worktree(&said), Some(other));
    assert!(is_there("other/src/b.ts") && !is_there("other/src/a.ts"), "{said:?}");
    assert!(is_there("main/src/a.ts") && !is_there("main/src/b.ts"), "{said:?}");
}

#[test]
fn settings_are_those_of_the_worktree_and_run_only_if_it_is_named() {
    let repository = Repository::new();
    let other = repository.at("other");
    let program = "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('./ran', import.meta.url), '');\nexport default { include: ['src/own.ts'] };\n";
    write(&other, ".codemap/config.ts", program);
    write(&other, ".codemap/recipes/mine.sql", "SELECT path FROM files");
    let mut server = Server::start(&repository.at("main"));
    let (is_there, said) = server.finds("both", &json!({ "in": other.join("src/a.ts") }));
    assert!(is_there, "the defaults");
    assert!(said.unwrap().contains("Its config is a program that didn't run"));
    assert!(!other.join(".codemap/ran").exists());

    let named = json!({ "root": other });
    assert_eq!(server.finds("both", &named), (false, Some(repository.text("other"))));
    assert!(other.join(".codemap/ran").exists());
    // It has run, so its settings count from now on.
    let (is_there, said) = server.finds("both", &json!({ "in": other.join("src/a.ts") }));
    assert_eq!((is_there, said), (false, Some(repository.text("other"))));

    let recipe = json!({ "recipe": "mine", "root": other });
    let said = server.ask("query_recipe", &recipe).unwrap();
    assert!(said[0].contains("src/own.ts") && !said[0].contains("src/a.ts"), "{said:?}");
    server.ask("query_recipe", &json!({ "recipe": "mine" })).unwrap_err();
}

#[test]
fn a_worktree_that_is_deleted_is_let_go() {
    let repository = Repository::new();
    let main = repository.at("main");
    let mut server = Server::start(&main);
    for round in 0..3 {
        if round > 0 {
            repository.add("other");
        }
        let root = json!({ "root": repository.text("other") });
        assert!(server.finds("in_other", &root).0, "{round}");
        repository.remove("other");
        git(&main, &["branch", "-qD", "other"]);
        thread::sleep(Duration::from_millis(2500));
        assert!(!repository.at("other").exists(), "{round}: somebody made it again");
        let said = server.ask("show", &json!({ "name": "a", "root": root["root"] })).unwrap_err();
        assert!(said.contains("there is no folder"), "{said}");
    }
    let log = fs::read_to_string(repository.at("log")).unwrap();
    assert!(!log.contains("other"), "{log}");
}

#[test]
fn worktrees_in_all_places() {
    let repository = Repository::new();
    let main = repository.at("main");
    repository.add("main/inside/deep");
    let mut server = Server::start(&main);
    // The innermost one counts.
    let deep = repository.text("main/inside/deep");
    let found = server.finds("in_deep", &json!({ "in": format!("{deep}/src/own.ts") }));
    assert_eq!(found, (true, Some(deep.clone())));
    drop(server);

    // And the other way round, with the first one as the other.
    let mut server = Server::start(Path::new(&deep));
    let found = server.finds("both", &json!({ "in": repository.text("main/src/a.ts") }));
    assert_eq!(found, (true, Some(repository.text("main"))));

    git(&main, &["worktree", "lock", &deep]);
    git(&main, &["worktree", "lock", &repository.text("other")]);
    assert!(server.finds("in_other", &json!({ "root": repository.text("other") })).0);

    // Somebody moves it without telling Git.
    rename(&repository.at("other"), &repository.at("moved"));
    let moved = json!({ "name": "a", "root": repository.text("moved") });
    let said = server.ask("show", &moved).unwrap_err();
    assert!(said.contains("git worktree repair"), "{said}");
    git(&repository.at("moved"), &["worktree", "repair"]);
    let said = server.ask("show", &moved).unwrap();
    assert_eq!(worktree(&said), Some(repository.text("moved")));
}

#[cfg(unix)]
#[test]
fn a_path_through_a_link_leads_there_too() {
    let repository = Repository::new();
    std::os::unix::fs::symlink(repository.at("other"), repository.at("link")).unwrap();
    let mut server = Server::start(&repository.at("main"));
    let elsewhere = (true, Some(repository.text("other")));
    assert_eq!(server.finds("in_other", &json!({ "root": repository.text("link") })), elsewhere);
    let place = json!({ "in": repository.text("link/src/own.ts") });
    assert_eq!(server.finds("in_other", &place), elsewhere);
}

#[test]
fn a_repository_without_files_of_its_own() {
    let repository = Repository::new();
    let bare = repository.at("bare/.git");
    git(&repository.at("main"), &["clone", "-q", "--bare", ".", bare.to_str().unwrap()]);
    let trees = ["one", "two"].map(|name| repository.at("bare").join(name));
    for (tree, name) in trees.iter().zip(["one", "two"]) {
        git(&bare, &["worktree", "add", "-q", "-b", name, tree.to_str().unwrap()]);
    }
    write(&trees[1], "src/own.ts", "export function inTwo() {}\n");
    let mut server = Server::start(&trees[0]);
    let found = server.finds("inTwo", &json!({ "root": trees[1] }));
    assert_eq!(found, (true, Some(trees[1].to_str().unwrap().to_owned())));
    let said = server.ask("show", &json!({ "name": "a", "root": repository.at("bare") }));
    assert!(said.unwrap_err().contains("isn't a worktree"));
}

#[test]
fn a_server_for_a_folder_of_the_repository() {
    let repository = Repository::new();
    let mut server = Server::start(&repository.at("main/packages/one"));
    let one = repository.text("other/packages/one");
    let found = server.finds("inOne", &json!({ "root": repository.text("other") }));
    assert_eq!(found, (true, Some(one.clone())));
    let found = server.finds("in_other", &json!({ "root": one }));
    assert_eq!(found, (false, Some(one)));
    fs::remove_dir_all(repository.at("other/packages")).unwrap();
    let other = repository.text("other");
    let said = server.ask("show", &json!({ "name": "a", "root": other })).unwrap_err();
    assert!(said.contains("doesn't have"), "{said}");
}

#[test]
fn an_index_outside_of_the_project_is_for_one_worktree() {
    let repository = Repository::new();
    let state = repository.text("state");
    let mut server = Server::start_with(&repository.at("main"), &["--state-dir", &state]);
    assert!(server.finds("both", &json!({})).0);
    let other = json!({ "name": "both", "root": repository.text("other") });
    let said = server.ask("show", &other).unwrap_err();
    assert!(said.contains("keeps its index outside of the project"), "{said}");
}

#[test]
fn many_worktrees_at_once_begin_with_a_copy() {
    let repository = Repository::new();
    let main = repository.at("main");
    let names: Vec<String> = (0..6).map(|number| format!("tree{number}")).collect();
    for name in &names {
        repository.add(name);
    }
    let mut server = Server::start(&main);
    assert!(server.finds("both", &json!({})).0);
    let started = Instant::now();
    for (id, name) in names.iter().enumerate() {
        let sql = "SELECT count(*) AS n FROM symbols WHERE name LIKE 'in\\_%' ESCAPE '\\'";
        let arguments = json!({ "sql": sql, "root": repository.text(name) });
        let params = json!({ "name": "query", "arguments": arguments });
        let message =
            json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": params });
        writeln!(server.input, "{message}").unwrap();
    }
    let mut seen = Vec::new();
    for _ in &names {
        let mut line = String::new();
        server.output.read_line(&mut line).unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        let index = usize::try_from(reply["id"].as_u64().unwrap()).unwrap();
        let text = reply["result"]["content"].to_string();
        assert!(text.contains(r#"[{\"n\":1}]"#), "{text}");
        assert!(text.contains(&names[index]), "{text}");
        seen.push(index);
    }
    seen.sort_unstable();
    assert_eq!(seen, [0, 1, 2, 3, 4, 5], "after {:?}", started.elapsed());
    let log = fs::read_to_string(repository.at("log")).unwrap();
    assert!(log.contains("Started from a copy of"), "{log}");
}

/// Leaves the file `ran` beside itself as soon as somebody runs it.
fn program(marker: &Path, more: &str) -> String {
    let marker = json!(marker);
    format!(
        "import {{ renameSync, writeFileSync }} from 'node:fs';\nwriteFileSync({marker}, '');\n{more}\nexport default {{ excludeDirNames: ['dist'] }};\n"
    )
}

#[test]
fn the_config_of_a_commit_runs_only_if_the_worktree_is_named() {
    let repository = Repository::new();
    let (other, ran) = (repository.at("other"), repository.at("ran"));
    write(&other, ".codemap/config.ts", &program(&ran, ""));
    git(&other, &["add", "-A"]);
    git(&other, &["commit", "-qm", "two"]);
    let mut server = Server::start(&repository.at("main"));
    let params = json!({ "path_prefix": format!("{}/src/", other.display()) });
    let mut question = json!({ "recipe": "large-functions", "params": params, "base": "other" });
    let said = server.ask("query_recipe", &question).unwrap_err();
    assert!(said.contains("doesn't run for a call that doesn't name this worktree"), "{said}");
    assert!(!ran.exists());
    question["root"] = json!(other);
    server.ask("query_recipe", &question).unwrap();
    assert!(ran.exists());
}

#[test]
fn whatever_writes_needs_the_name_of_the_worktree() {
    let repository = Repository::new();
    repository.add("main/inside/deep");
    let (main, other) = (repository.at("main"), repository.text("other"));
    let report = "TN:\nSF:src/a.ts\nDA:1,1\nLF:1\nLH:1\nend_of_record\n";
    for place in ["other", "main/inside/deep"] {
        write(&repository.at(place), "coverage.info", report);
    }
    let row = json!([{ "file_path": "inside/deep/src/a.ts", "line_start": 1, "before_pattern": "both", "after_pattern": "all" }]);
    let params = json!({ "path_prefix": format!("{other}/src/") });
    let mut server = Server::start(&main);
    for (tool, arguments) in [
        ("save_baseline", json!({ "name": "x", "recipe": "unimported-exports", "params": params })),
        ("ingest_coverage", json!({ "path": format!("{other}/coverage.info") })),
        ("ingest_coverage", json!({ "path": "inside/deep/coverage.info" })),
        ("apply", json!({ "rows": row, "yes": true })),
        ("apply", json!({ "rows": row, "dry_run": true })),
    ] {
        let said = server.ask(tool, &arguments).unwrap_err();
        assert!(said.contains(r#"Add \"root\""#), "{tool} {arguments}: {said}");
    }
    for place in ["other", "main/inside/deep"] {
        assert!(!repository.at(place).join(".codemap").exists(), "{place}");
    }
    let named = json!({ "path": format!("{other}/coverage.info"), "root": other });
    assert_eq!(worktree(&server.ask("ingest_coverage", &named).unwrap()), Some(other));

    // With `root` too, a worktree inside of the one that is named is another one.
    let mut server = Server::start(&repository.at("other"));
    let arguments = json!({ "rows": row, "yes": true, "root": main });
    let said = server.ask("apply", &arguments).unwrap();
    assert!(said[0].contains("belongs to another worktree or repository"), "{said:?}");
    let file = repository.at("main/inside/deep/src/a.ts");
    assert!(fs::read_to_string(file).unwrap().contains("both"));
}

#[test]
fn arguments_are_those_of_the_recipe_in_the_worktree() {
    let repository = Repository::new();
    for (place, name) in [("main", "ours"), ("other", "theirs")] {
        let params = format!(
            "---\nparams:\n  - name: {name}\n    type: string\n    required: true\n---\nMine\n"
        );
        let recipes = repository.at(place).join(".codemap/recipes");
        write(&recipes, "mine.md", &params);
        write(&recipes, "mine.sql", &format!("SELECT :{name} AS given"));
    }
    let mut server = Server::start(&repository.at("main"));
    let other = repository.text("other");
    let misplaced = json!({ "recipe": "mine", "theirs": "a", "root": other });
    let said = server.ask("query_recipe", &misplaced).unwrap_err();
    assert!(said.contains(r#"go into params: {"theirs":"a"}"#), "{said}");
    let misplaced = json!({ "recipe": "mine", "ours": "a", "root": other });
    let said = server.ask("query_recipe", &misplaced).unwrap_err();
    assert!(!said.contains("go into params"), "{said}");
}

/// The config swaps the folder while the call waits for it. Windows doesn't let anybody
/// do that while a program runs in there.
#[cfg(unix)]
#[test]
fn a_folder_that_takes_the_place_of_a_worktree_is_not_read() {
    let repository = Repository::new();
    let [other, foreign, away] = ["other", "foreign", "away"].map(|name| repository.at(name));
    write(&foreign, "src/own.ts", "export function foreignOnly() {}\n");
    git(&foreign, &["init", "-q", "-b", "main"]);
    let swap = format!(
        "renameSync({}, {});\nrenameSync({}, {});",
        json!(other),
        json!(away),
        json!(foreign),
        json!(other)
    );
    write(&other, ".codemap/config.ts", &program(&repository.at("ran"), &swap));
    let mut server = Server::start(&repository.at("main"));
    let question = json!({ "name": "foreignOnly", "root": other });
    let said = server.ask("show", &question).unwrap_err();
    assert!(repository.at("ran").exists() && away.exists(), "{said}");
    assert!(said.contains("was replaced meanwhile"), "{said}");
    assert!(!other.join(".codemap").exists(), "somebody has indexed it");
    let said = server.ask("show", &question).unwrap_err();
    assert!(said.contains("isn't a worktree"), "{said}");
}

#[test]
fn a_worktree_that_is_made_anew_has_its_own_settings() {
    let repository = Repository::new();
    let (main, other) = (repository.at("main"), repository.at("other"));
    let time = std::time::SystemTime::now() - Duration::from_secs(60);
    let configure = |file: &str| {
        write(&other, ".codemap/config.json", &format!("{{ \"include\": [\"src/{file}.ts\"] }}"));
        let config = fs::File::options().write(true).open(other.join(".codemap/config.json"));
        config.unwrap().set_modified(time).unwrap();
    };
    configure("own");
    let mut server = Server::start(&main);
    let named = json!({ "root": other });
    assert!(!server.finds("both", &named).0);
    repository.remove("other");
    git(&main, &["worktree", "add", "-q", "-b", "again", other.to_str().unwrap()]);
    configure("a.b"); // As long as the other one.
    fs::rename(other.join("src/a.ts"), other.join("src/a.b.ts")).unwrap();
    assert!(server.finds("both", &named).0);
}

/// A run that has begun before must not make the folder again. Then Git couldn't make
/// another worktree there.
#[test]
fn a_deleted_worktree_never_comes_back() {
    let rounds = std::env::var("ROUNDS").map_or(6, |rounds| rounds.parse().unwrap());
    let refused = AtomicUsize::new(0);
    let go = |seed: usize, starts_there: bool| {
        let repository = Repository::new();
        let (main, other) = (repository.at("main"), repository.at("other"));
        for index in 0..200 {
            write(&main, &format!("src/many/{index}.ts"), "export const a = 1;\n");
        }
        git(&main, &["add", "-A"]);
        git(&main, &["commit", "-qm", "many"]);
        let mut server = Server::start(&main);
        for round in 0..rounds {
            let mut inside = starts_there.then(|| Server::start(&other));
            let root = json!({ "root": other });
            match &mut inside {
                Some(inside) => assert!(inside.finds("both", &json!({})).0),
                None => assert!(server.finds("both", &root).0),
            }
            write(&other, "src/later.ts", "export function later() {}\n");
            let pause = (seed * 131 + round * 97) % 450;
            thread::sleep(Duration::from_millis(u64::try_from(pause).unwrap()));
            if !repository.remove("other") {
                refused.fetch_add(1, Ordering::Relaxed);
            }
            if round % 2 == 0 {
                thread::sleep(Duration::from_millis(700));
                // Windows keeps the folder in which a program was started, but empty.
                let is_kept = cfg!(windows) && starts_there;
                let gone = if is_kept { other.join(".codemap") } else { other.clone() };
                assert!(!gone.exists(), "{round}, after {pause} ms: it came back");
            }
            drop(inside);
            git(&main, &["worktree", "prune"]);
            git(&main, &["worktree", "add", "-q", "--detach", other.to_str().unwrap()]);
        }
    };
    thread::scope(|scope| {
        for seed in 0..4 {
            let go = &go;
            scope.spawn(move || go(seed, seed % 2 == 1));
        }
    });
    println!("Git was in the way of a run {refused:?} times in {} rounds", rounds * 4);
}
