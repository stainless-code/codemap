//! The life of `codemap mcp` and `codemap serve`: how they start, how a call
//! waits or stops, and what is left when they end.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{self, Child, ChildStdin, ChildStdout, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

/// Enough for a run that can be met halfway.
const FILES: usize = 3000;
/// Counts for minutes.
const ENDLESS: &str = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) AS n FROM n WHERE i < 0";
const PATHS: &str = "SELECT path FROM files ORDER BY path";

fn project() -> TempDir {
    let folder = tempfile::tempdir().unwrap();
    fs::write(folder.path().join("a.css"), ".a { color: red }\n").unwrap();
    folder
}

fn large_project() -> TempDir {
    let folder = project();
    for index in 0..FILES {
        let text = format!(".c{index} {{ color: red }}\n").repeat(20);
        fs::write(folder.path().join(format!("{index}.css")), text).unwrap();
    }
    folder
}

fn codemap(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
    command
        .current_dir(root)
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .env_remove("CODEMAP_WATCH")
        .args(["--root", root.to_str().unwrap()])
        .args(args);
    command
}

fn lock(root: &Path) -> PathBuf {
    root.join(".codemap/index.lock")
}

/// The program that makes the index right now.
fn holder(root: &Path) -> Option<u64> {
    serde_json::from_slice::<Value>(&fs::read(lock(root)).ok()?).ok()?["pid"].as_u64()
}

fn wait_until(what: &str, mut is_so: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !is_so() {
        assert!(Instant::now() < end, "not in time: {what}");
        thread::sleep(Duration::from_millis(2));
    }
}

/// Another program that makes the index, as far as a server can see.
fn hold_lock(root: &Path) {
    fs::create_dir_all(root.join(".codemap")).unwrap();
    let content = json!({
        "pid": process::id(),
        "started_at": "2999-01-01T00:00:00.000Z",
        "files": { "done": 250, "total": 900 },
    });
    fs::write(lock(root), content.to_string()).unwrap();
}

struct Mcp {
    process: Child,
    input: Option<ChildStdin>,
    output: Option<BufReader<ChildStdout>>,
}

impl Mcp {
    fn start(root: &Path) -> Self {
        Self::start_with(root, &["mcp"])
    }

    fn start_with(root: &Path, args: &[&str]) -> Self {
        Self::start_as(codemap(root, args))
    }

    fn start_as(mut command: Command) -> Self {
        let mut process = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let input = process.stdin.take();
        let output = process.stdout.take().map(BufReader::new);
        Self { process, input, output }
    }

    fn send(&mut self, mut message: Value) {
        message["jsonrpc"] = "2.0".into();
        writeln!(self.input.as_mut().unwrap(), "{message}").unwrap();
    }

    fn ask(&mut self, id: u32, sql: &str) {
        self.ask_tool(id, "query", &json!({ "sql": sql }));
    }

    fn ask_tool(&mut self, id: u32, tool: &str, arguments: &Value) {
        let params = json!({ "name": tool, "arguments": arguments });
        self.send(json!({ "id": id, "method": "tools/call", "params": params }));
    }

    fn receive(&mut self) -> Value {
        let mut line = String::new();
        self.output.as_mut().unwrap().read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn receive_text(&mut self, id: u32) -> String {
        let reply = self.receive();
        assert_eq!(reply["id"], id, "{reply}");
        reply["result"]["content"][0]["text"].as_str().unwrap().to_owned()
    }

    fn close_input(&mut self) {
        drop(self.input.take());
    }

    fn leave(&mut self) {
        self.close_input();
        drop(self.output.take());
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        drop(self.process.kill());
        drop(self.process.wait());
    }
}

struct Http {
    process: Child,
    port: u16,
    log: PathBuf,
}

impl Http {
    /// Another program may take the port that was free a moment ago.
    fn start(root: &Path) -> Self {
        Self::start_with(root, &[])
    }

    fn start_with(root: &Path, args: &[&str]) -> Self {
        (0..5).find_map(|_| Self::try_start(root, args)).unwrap()
    }

    fn try_start(root: &Path, args: &[&str]) -> Option<Self> {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let log = root.join("server.log");
        let mut process = codemap(root, &["serve", "--port", &port.to_string()])
            .args(args)
            .stdout(Stdio::null())
            .stderr(fs::File::create(&log).unwrap())
            .spawn()
            .unwrap();
        let says = |what: &str| fs::read_to_string(&log).unwrap().contains(what);
        wait_until("the server listens", || {
            says("listening on") || process.try_wait().unwrap().is_some()
        });
        if says("is in use") {
            return None;
        }
        Some(Self { process, port, log })
    }

    fn send(&self, sql: &str) -> TcpStream {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        let body = json!({ "sql": sql }).to_string();
        write!(
            stream,
            "POST /tool/query HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            self.port,
            body.len()
        )
        .unwrap();
        stream
    }

    /// The answer to a request without a body, with its headers.
    fn get(&self, path: &str, headers: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        write!(
            stream,
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n{headers}\r\n",
            self.port
        )
        .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        answer
    }

    fn ask(&self, sql: &str) -> String {
        let mut answer = String::new();
        if let Err(error) = self.send(sql).read_to_string(&mut answer) {
            panic!("{error}: {answer}\n{}", fs::read_to_string(&self.log).unwrap());
        }
        answer
    }
}

impl Drop for Http {
    fn drop(&mut self) {
        drop(self.process.kill());
        drop(self.process.wait());
    }
}

#[test]
fn answers_at_once_and_a_question_waits_for_the_first_index() {
    let folder = project();
    hold_lock(folder.path());
    let mut mcp = Mcp::start(folder.path());
    mcp.send(json!({ "id": 1, "method": "initialize", "params": {} }));
    assert_eq!(mcp.receive()["result"]["serverInfo"]["name"], "codemap");
    mcp.ask(2, PATHS);
    mcp.send(json!({ "id": 3, "method": "ping" }));
    assert_eq!(mcp.receive()["id"], 3);

    fs::remove_file(lock(folder.path())).unwrap();

    assert_eq!(mcp.receive_text(2), r#"[{"path":"a.css"}]"#);
}

#[test]
fn a_cancelled_call_ends_and_gets_no_answer() {
    let folder = project();
    let mut mcp = Mcp::start(folder.path());
    mcp.ask(1, PATHS);
    mcp.receive();
    mcp.ask(2, ENDLESS);
    thread::sleep(Duration::from_millis(100));
    let cancel =
        |id: u32| json!({ "method": "notifications/cancelled", "params": { "requestId": id } });
    mcp.send(cancel(2));
    mcp.ask(3, PATHS);
    assert_eq!(mcp.receive()["id"], 3);

    let started = Instant::now();
    mcp.leave();
    assert!(mcp.process.wait().unwrap().success());
    assert!(started.elapsed() < Duration::from_millis(900), "the query still ran");
}

/// More questions than are answered at once wait for their turn, and nothing else
/// does.
#[test]
fn many_calls_wait_for_their_turn() {
    const MANY: u32 = 40;
    let folder = project();
    let mut mcp = Mcp::start(folder.path());
    mcp.ask(1000, PATHS);
    mcp.receive();
    for id in 0..MANY {
        mcp.ask(id, ENDLESS);
    }
    for id in MANY..MANY + 3 {
        mcp.ask(id, PATHS);
    }
    thread::sleep(Duration::from_millis(500));
    mcp.send(json!({ "id": 1001, "method": "ping" }));
    assert_eq!(mcp.receive()["id"], 1001, "the calls behind the endless ones had a turn");

    let cancel =
        |id: u32| json!({ "method": "notifications/cancelled", "params": { "requestId": id } });
    mcp.send(cancel(MANY + 1));
    for id in 0..MANY {
        mcp.send(cancel(id));
    }
    let mut answered = [mcp.receive(), mcp.receive()].map(|answer| answer["id"].as_u64().unwrap());
    answered.sort_unstable();
    assert_eq!(answered, [u64::from(MANY), u64::from(MANY + 2)]);
}

/// A client that sends calls without end must not fill the memory, and is still heard.
#[test]
fn only_so_many_calls_may_wait() {
    let folder = project();
    let mut mcp = Mcp::start_with(folder.path(), &["mcp", "--no-watch"]);
    mcp.ask(0, PATHS);
    mcp.receive();
    for id in 1..=230 {
        mcp.ask(id, ENDLESS);
    }
    mcp.send(json!({ "id": 300, "method": "ping" }));
    let mut refused = 0;
    while let reply = mcp.receive()
        && reply["id"] != 300
    {
        assert_eq!(reply["error"]["code"], -32000, "{reply}");
        refused += 1;
    }
    // At most 8 have begun, and 200 wait.
    assert!((22..=30).contains(&refused), "{refused}");
    for id in 1..=230 {
        let params = json!({ "requestId": id });
        mcp.send(json!({ "method": "notifications/cancelled", "params": params }));
    }
    // It takes a moment until all of them are gone.
    wait_until("there is room again", || {
        mcp.ask(301, PATHS);
        mcp.receive().to_string().contains("a.css")
    });
}

#[test]
fn without_the_token_health_only_says_that_the_server_is_up() {
    let folder = project();
    let http = Http::start_with(folder.path(), &["--token", "secret"]);
    let body = |answer: &str| answer.split_once("\r\n\r\n").unwrap().1.to_owned();
    for headers in ["", "Authorization: Bearer wrong\r\n"] {
        let answer = http.get("/health", headers);
        assert!(answer.starts_with("HTTP/1.1 200 "), "{answer}");
        assert_eq!(body(&answer), r#"{"ok":true}"#);
        assert!(!answer.to_lowercase().contains("x-codemap"), "{answer}");
    }
    let refused = http.get("/tools", "");
    assert!(refused.starts_with("HTTP/1.1 401 "), "{refused}");
    assert!(!refused.to_lowercase().contains("x-codemap"), "{refused}");
    let twice = http.get("/health", "Origin:\r\nOrigin: http://example.com\r\n");
    assert!(twice.starts_with("HTTP/1.1 400 "), "{twice}");
    assert!(!twice.to_lowercase().contains("x-codemap"), "{twice}");

    let known = http.get("/health", "Authorization: Bearer secret\r\n");
    assert!(known.contains("X-Codemap-Version: "), "{known}");
    assert!(body(&known).starts_with(r#"{"ok":true,"version":""#), "{known}");

    let open = Http::start(folder.path()).get("/health", "");
    assert!(body(&open).starts_with(r#"{"ok":true,"version":""#), "{open}");
}

#[test]
fn the_index_run_ends_when_the_client_leaves() {
    let folder = large_project();
    let root = folder.path();
    let mut mcp = Mcp::start(root);
    let server = u64::from(mcp.process.id());
    wait_until("the run begins", || holder(root).is_some());
    assert_ne!(holder(root), Some(server), "the run has a program of its own");

    mcp.leave();

    assert!(mcp.process.wait().unwrap().success());
    assert!(!lock(root).exists());
    assert!(!root.join(".codemap/index.db").exists());
}

#[test]
fn the_index_run_ends_when_the_server_is_killed() {
    let folder = large_project();
    let root = folder.path();
    let mut mcp = Mcp::start(root);
    wait_until("the run begins", || holder(root).is_some());

    mcp.process.kill().unwrap();
    mcp.process.wait().unwrap();

    // It leaves its lock, which counts for nothing without the program.
    thread::sleep(Duration::from_millis(300));
    assert!(!root.join(".codemap/index.db").exists());
    let next = codemap(root, &["--full"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    assert!(next.unwrap().success());
    assert!(!lock(root).exists());
}

#[test]
fn two_servers_share_one_index() {
    let folder = large_project();
    let mut servers = [Mcp::start(folder.path()), Mcp::start(folder.path())];
    for mcp in &mut servers {
        mcp.ask(1, "SELECT count(*) AS n FROM files");
    }
    let http = Http::start(folder.path());
    let expected = format!("[{{\"n\":{}}}]", FILES + 1);
    for mcp in &mut servers {
        assert_eq!(mcp.receive_text(1), expected);
    }
    let answer = http.ask("SELECT count(*) AS n FROM files");
    assert!(answer.starts_with("HTTP/1.1 200 OK\r\n"), "{answer}");
    assert!(answer.ends_with(&expected), "{answer}");
}

#[test]
fn an_older_server_stays_away_from_a_newer_index() {
    let folder = project();
    let root = folder.path();
    let run = codemap(root, &["--full"]).stdout(Stdio::null()).status();
    assert!(run.unwrap().success());
    let database = root.join(".codemap/index.db");
    let set = |version: &str| {
        let db = codemap_db::open(&database).unwrap();
        codemap_db::set_meta(&db, "schema_version", version).unwrap();
    };
    set("9999");
    let mut mcp = Mcp::start(root);
    mcp.ask(1, PATHS);
    let said = mcp.receive_text(1);
    assert!(said.contains("A newer version of codemap wrote the index (schema 9999,"), "{said}");
    let db = codemap_db::open_read_only(&database).unwrap();
    assert_eq!(codemap_db::meta(&db, "schema_version").unwrap().as_deref(), Some("9999"));

    set("1");
    mcp.ask(2, PATHS);
    assert_eq!(mcp.receive_text(2), r#"[{"path":"a.css"}]"#);
}

#[test]
fn a_client_that_leaves_frees_its_query() {
    let folder = project();
    let http = Http::start(folder.path());
    assert!(http.ask(PATHS).contains("a.css"));
    drop(http.send(ENDLESS));
    thread::sleep(Duration::from_millis(400));
    #[cfg(unix)]
    {
        let mut http = http;
        end(&http.process);
        let started = Instant::now();
        assert!(http.process.wait().unwrap().success());
        assert!(started.elapsed() < Duration::from_secs(1), "the query still ran");
    }
}

#[test]
fn a_question_goes_by_the_settings_of_now() {
    let folder = project();
    let root = folder.path();
    fs::write(root.join("b.ts"), "").unwrap();
    let mut mcp = Mcp::start(root);
    mcp.ask(1, PATHS);
    assert_eq!(mcp.receive_text(1), r#"[{"path":"a.css"},{"path":"b.ts"}]"#);
    fs::write(root.join(".codemap/config.json"), r#"{ "include": ["*.ts"] }"#).unwrap();
    mcp.ask(2, PATHS);
    assert_eq!(mcp.receive_text(2), r#"[{"path":"b.ts"}]"#);
}

/// Three files that have nothing to do with each other.
fn separate_files() -> TempDir {
    let folder = tempfile::tempdir().unwrap();
    for name in ["one", "two", "three"] {
        let text = format!("export function {name}() {{}}\n{name}();\n");
        fs::write(folder.path().join(format!("{name}.ts")), text).unwrap();
    }
    folder
}

#[test]
fn a_question_about_a_name_reads_only_its_files() {
    let folder = separate_files();
    let mut mcp = Mcp::start_with(folder.path(), &["mcp", "--no-watch"]);

    mcp.ask_tool(1, "show", &json!({ "name": "one" }));
    let answer = mcp.receive().to_string();
    assert!(answer.contains("one.ts"), "{answer}");
    assert!(answer.contains("scoped") && answer.contains("partial"), "{answer}");

    let find = json!({ "recipe": "find-references", "params": { "name": "two" } });
    mcp.ask_tool(2, "query_recipe", &find);
    let answer = mcp.receive().to_string();
    assert!(answer.contains("two.ts") && answer.contains("partial"), "{answer}");

    mcp.ask(3, PATHS);
    let answer = mcp.receive();
    let rows = answer["result"]["content"][0]["text"].as_str().unwrap();
    assert_eq!(rows, r#"[{"path":"one.ts"},{"path":"three.ts"},{"path":"two.ts"}]"#);
    assert!(!answer.to_string().contains("partial"), "{answer}");
}

/// As the command does, without making an index.
#[test]
fn a_question_about_tests_reads_only_the_imports() {
    let folder = separate_files();
    let root = folder.path();
    let text =
        "import { one } from './one';\nimport { test } from 'vitest';\ntest('a', () => one());\n";
    fs::write(root.join("one.test.ts"), text).unwrap();
    let mut mcp = Mcp::start_with(root, &["mcp", "--no-watch"]);
    for (id, paths, expected) in [(1, json!([]), "[]"), (2, json!(["one.ts"]), "one.test.ts")] {
        mcp.ask_tool(id, "affected", &json!({ "paths": paths }));
        let answer = mcp.receive().to_string();
        assert!(answer.contains(expected) && !answer.contains("isError"), "{answer}");
        assert!(!root.join(".codemap/index.db").exists(), "{answer}");
        if id == 2 {
            assert!(answer.contains(r#"\"mode\":\"imports\",\"files\":4"#), "{answer}");
            assert!(answer.contains(r#"\"coverage\":\"full\""#), "{answer}");
            assert!(!answer.contains("No indexed commit"), "{answer}");
        }
    }

    // An index that is there is used, and follows the files.
    mcp.ask(3, PATHS);
    mcp.receive();
    fs::write(root.join("two.test.ts"), text.replace("one", "two")).unwrap();
    mcp.ask_tool(4, "affected", &json!({ "paths": ["two.ts"] }));
    let answer = mcp.receive().to_string();
    assert!(answer.contains("two.test.ts") && answer.contains("incremental"), "{answer}");
}

/// Whatever the index is like: there is nothing to look up in it.
#[test]
fn no_changed_file_needs_no_index() {
    let folder = separate_files();
    let root = folder.path();
    let run = codemap(root, &["--files", "one.ts"]).stdout(Stdio::null()).status();
    assert!(run.unwrap().success());
    fs::write(root.join(".codemap/config.json"), r#"{ "autoIndex": false }"#).unwrap();
    let mut mcp = Mcp::start_with(root, &["mcp", "--no-watch"]);
    mcp.ask_tool(1, "affected", &json!({ "paths": [] }));
    let answer = mcp.receive().to_string();
    assert!(answer.contains("No file has changed") && !answer.contains("isError"), "{answer}");
}

#[test]
fn questions_at_once_each_get_their_files() {
    let folder = separate_files();
    let mut mcp = Mcp::start_with(folder.path(), &["mcp", "--no-watch"]);
    let names = ["one", "two", "three"];
    for (id, name) in (0..).zip(names) {
        mcp.ask_tool(id, "show", &json!({ "name": name }));
    }
    for _ in names {
        let answer = mcp.receive();
        let name = names[usize::try_from(answer["id"].as_u64().unwrap()).unwrap()];
        assert!(answer.to_string().contains(&format!("{name}.ts")), "{name}: {answer}");
    }
}

fn git(root: &Path, args: &[&str]) {
    let author = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
    let done = Command::new("git").current_dir(root).args(author).args(args).output().unwrap();
    assert!(done.status.success(), "{done:?}");
}

#[test]
fn a_question_about_a_change_does_not_run_its_config() {
    let folder = project();
    let root = folder.path();
    fs::create_dir(root.join(".codemap")).unwrap();
    let config = root.join(".codemap/config.js");
    fs::write(&config, "export default {};").unwrap();
    fs::write(root.join("a.ts"), "export function a() {}\n").unwrap();
    git(root, &["init", "-q"]);
    git(root, &["add", "-A", "-f"]);
    git(root, &["commit", "-qm", "a"]);
    let mut mcp = Mcp::start(root);
    mcp.ask(1, PATHS);
    mcp.receive();

    fs::write(root.join("a.ts"), "export function b() {}\n").unwrap();
    let trace = root.join("trace");
    let program = format!(
        "import fs from 'node:fs';\nfs.writeFileSync({trace:?}, '');\nexport default {{}};"
    );
    fs::write(&config, program).unwrap();
    mcp.send(json!({ "id": 2, "method": "tools/call", "params": { "name": "changes" } }));
    let answer = mcp.receive_text(2);
    assert!(answer.contains("`b`"), "{answer}");
    assert!(!trace.exists(), "the config ran");
}

/// SIGTERM, as a service manager sends it.
#[cfg(unix)]
fn end(process: &Child) {
    let ended = Command::new("kill").arg(process.id().to_string()).status();
    assert!(ended.unwrap().success());
}

#[cfg(unix)]
#[test]
fn a_question_gets_its_answer_when_the_server_is_told_to_end() {
    let folder = project();
    let mut http = Http::start(folder.path());
    http.ask(PATHS);
    let count = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 1000000) SELECT count(*) AS n FROM n";
    let mut stream = http.send(count);
    thread::sleep(Duration::from_millis(50));
    end(&http.process);
    let ended = Instant::now();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    assert!(answer.ends_with(r#"[{"n":1000000}]"#), "{answer}");
    assert!(http.process.wait().unwrap().success());
    assert!(ended.elapsed() < Duration::from_secs(4), "it waited for the client to disconnect");
    drop(stream);
}

#[test]
fn a_new_recipe_is_there_at_once() {
    let folder = project();
    let mut mcp = Mcp::start(folder.path());
    let recipe = json!({ "recipe": "all-files" });
    mcp.ask_tool(1, "query_recipe", &recipe);
    assert!(mcp.receive_text(1).contains("unknown recipe"));
    let recipes = folder.path().join(".codemap/recipes");
    fs::create_dir_all(&recipes).unwrap();
    fs::write(recipes.join("all-files.sql"), PATHS).unwrap();
    mcp.ask_tool(2, "query_recipe", &recipe);
    assert_eq!(mcp.receive_text(2), r#"[{"path":"a.css"}]"#);
}

#[test]
fn a_person_chooses_the_tools() {
    let folder = project();
    let tools_with = |chosen: &str| {
        let asked = codemap(folder.path(), &["mcp", "--no-watch"])
            .env("CODEMAP_MCP_TOOLS", chosen)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            asked.stdin.as_ref().unwrap(),
            "{}",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })
        )
        .unwrap();
        let done = asked.wait_with_output().unwrap();
        let answer: Value = serde_json::from_slice(&done.stdout).unwrap();
        let tools = answer["result"]["tools"].as_array().unwrap().clone();
        let names = tools.iter().map(|tool| tool["name"].as_str().unwrap().to_owned());
        (names.collect::<Vec<_>>(), String::from_utf8(done.stderr).unwrap())
    };
    let (tools, log) = tools_with("query, nope,show");
    assert_eq!(tools, ["query", "show"]);
    assert!(log.contains("ignoring CODEMAP_MCP_TOOLS entry: unknown tool \"nope\"."), "{log}");
    assert!(tools_with("  ").0.len() > 15);
}

/// A run that ends early is an error for whoever began it. Others who waited for
/// it can still get their answer.
#[cfg(unix)]
#[test]
fn a_question_does_not_get_the_error_of_another_one() {
    let folder = large_project();
    let mut mcp = Mcp::start_with(folder.path(), &["mcp", "--no-watch"]);
    mcp.ask(1, PATHS);
    wait_until("the run has begun", || holder(folder.path()).is_some());
    mcp.ask(2, "SELECT count(*) AS n FROM files");
    // The second question is there when it answers this.
    mcp.send(json!({ "id": 3, "method": "ping" }));
    assert_eq!(mcp.receive()["id"], 3);
    thread::sleep(Duration::from_millis(50));
    let run = holder(folder.path()).unwrap().to_string();
    assert!(Command::new("kill").args(["-9", &run]).status().unwrap().success());

    let first = mcp.receive_text(1);
    assert!(first.contains("The index run stopped early"), "{first}");
    assert_eq!(mcp.receive_text(2), format!("[{{\"n\":{}}}]", FILES + 1));
}

#[test]
fn a_server_ends_when_nobody_reads_its_answers() {
    let folder = project();
    let mut process = codemap(folder.path(), &["mcp", "--no-watch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    drop(process.stdout.take());
    let mut input = process.stdin.take().unwrap();
    // A program that another test starts right now can hold the output for a moment.
    // Then an answer still finds a reader, so there has to be a next one.
    wait_until("the server ends", || {
        drop(writeln!(input, "{}", json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })));
        process.try_wait().unwrap().is_some()
    });
}

/// Another program can still hold the input, so its end alone isn't enough.
#[cfg(unix)]
#[test]
fn a_server_ends_when_its_client_is_killed() {
    let folder = project();
    let program = env!("CARGO_BIN_EXE_codemap");
    // Many shells give a program in the background an empty input.
    let start = "exec 3<&0; \"$0\" --root \"$1\" mcp --no-watch <&3 & echo $!; wait";
    let mut client = Command::new("sh")
        .args(["-c", start, program])
        .arg(folder.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    // Who starts after its client is gone can't know that it had one.
    let mut input = client.stdin.take().unwrap();
    writeln!(input, "{}", json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })).unwrap();
    let mut lines = BufReader::new(client.stdout.take().unwrap()).lines().map(Result::unwrap);
    let server = lines.next().unwrap();
    assert!(lines.next().unwrap().contains("\"id\":1"));
    let is_running =
        || Command::new("kill").args(["-0", &server]).output().unwrap().status.success();
    assert!(is_running());
    client.kill().unwrap();
    client.wait().unwrap();
    wait_until("the server ends", || !is_running());
}

#[test]
fn health_says_that_an_update_is_due() {
    let folder = project();
    let http = Http::start_with(folder.path(), &["--debounce", "60000"]);
    http.ask(PATHS);
    let health = || {
        let answer = http.get("/health", "");
        let body = answer.split_once("\r\n\r\n").unwrap().1;
        serde_json::from_str::<Value>(body).unwrap()["index_freshness"].clone()
    };
    wait_until("it watches", || health()["watch_active"] == true);
    let write = |color: &str| fs::write(folder.path().join("a.css"), color).unwrap();
    write(".a { color: blue }\n");
    wait_until("it has seen the edit", || health()["pending_sync"] == true);
    let freshness = health();
    assert!(freshness["warning"].as_str().unwrap().contains("pending"), "{freshness}");
    assert_ne!(freshness["pending_paths"], 0, "{freshness}");
}

/// A script that sends all and closes its input still reads the answers, also
/// if the index isn't there yet.
#[test]
fn a_script_that_closes_its_input_gets_all_answers() {
    let folder = large_project();
    let mut mcp = Mcp::start_with(folder.path(), &["mcp", "--no-watch"]);
    mcp.ask(1, "SELECT count(*) AS n FROM files");
    mcp.close_input();
    assert_eq!(mcp.receive_text(1), format!("[{{\"n\":{}}}]", FILES + 1));
    assert!(mcp.process.wait().unwrap().success());
}

/// The client closes the input first, and then loses its patience.
#[cfg(unix)]
#[test]
fn a_server_that_finishes_its_answers_still_ends_when_it_is_told_to() {
    let folder = project();
    let mut mcp = Mcp::start(folder.path());
    mcp.ask(1, PATHS);
    mcp.receive();
    mcp.ask(2, ENDLESS);
    mcp.close_input();
    thread::sleep(Duration::from_millis(300));
    assert!(mcp.process.try_wait().unwrap().is_none(), "nobody reads any more?");
    let started = Instant::now();
    end(&mcp.process);
    assert!(mcp.process.wait().unwrap().success());
    assert!(started.elapsed() < Duration::from_millis(1500), "{:?}", started.elapsed());
}

#[test]
fn a_path_of_another_checkout_is_no_calm_answer() {
    let folder = project();
    let root = folder.path();
    fs::write(root.join(".gitignore"), "worktrees/\n").unwrap();
    git(root, &["init", "-q", "-b", "main"]);
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", "one"]);
    git(root, &["worktree", "add", "-q", "worktrees/other"]);
    let inside = "worktrees/other/a.css";
    let beside = tempfile::tempdir().unwrap();
    let clone = dunce::canonicalize(beside.path()).unwrap().join("clone");
    git(root, &["clone", "-q", ".", clone.to_str().unwrap()]);
    let full = clone.join("a.css").to_str().unwrap().to_owned();
    let mut mcp = Mcp::start_with(root, &["mcp", "--no-watch"]);
    for (id, (tool, arguments)) in [
        ("affected", json!({ "paths": ["a.css", inside] })),
        ("affected", json!({ "paths": [full] })),
        ("impact", json!({ "target": full })),
        ("show", json!({ "name": "a", "in": "worktrees/other" })),
        ("search", json!({ "texts": ["red"], "in": inside })),
    ]
    .into_iter()
    .enumerate()
    {
        mcp.ask_tool(u32::try_from(id).unwrap(), tool, &arguments);
        let reply = mcp.receive();
        assert_eq!(reply["result"]["isError"], true, "{tool} {arguments}: {reply}");
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("belongs to another checkout"), "{text}");
    }
    mcp.ask_tool(90, "affected", &json!({ "paths": ["a.css"] }));
    assert!(mcp.receive()["result"].get("isError").is_none());
}

/// `affected` on the command line, and what it says.
fn affected(folder: &Path, paths: &[&str]) -> (bool, String) {
    let done = codemap(folder, &["affected"]).args(paths).output().unwrap();
    (done.status.success(), String::from_utf8(done.stderr).unwrap())
}

/// `git diff --name-only main | codemap affected --stdin`, after a change that
/// deletes many files. Some have names that Git writes in quotes.
#[cfg(unix)]
#[test]
fn many_deleted_files_start_git_as_often_as_one() {
    use std::os::unix::fs::PermissionsExt;

    let folder = project();
    let root = folder.path();
    let tools = tempfile::tempdir().unwrap();
    let (program, starts) = (tools.path().join("git"), tools.path().join("starts"));
    let path = std::env::var("PATH").unwrap();
    let script =
        format!("#!/bin/sh\necho >> '{}'\nPATH='{path}' exec git \"$@\"\n", starts.display());
    fs::write(&program, script).unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();

    let many: Vec<String> = (0..250).map(|index| format!("many/{index}.ts")).collect();
    let quoted = ["año.ts", "a\tb.ts", "say \"hi\".ts"];
    fs::create_dir(root.join("many")).unwrap();
    for name in many.iter().map(String::as_str).chain(quoted).chain(["one.ts"]) {
        fs::write(root.join(name), "").unwrap();
    }
    git(root, &["init", "-q", "-b", "main"]);
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", "one"]);
    let count = |deleted: &[&str], more: &str| {
        git(root, &["checkout", "-q", "--detach", "main"]);
        for name in deleted {
            fs::remove_file(root.join(name)).unwrap();
        }
        git(root, &["commit", "-qam", "deleted", "--allow-empty"]);
        assert!(codemap(root, &[]).output().unwrap().status.success());
        let mut diff = Command::new("git");
        let diff = diff.current_dir(root).args(["diff", "--name-only", "main"]).output();
        let mut listed = diff.unwrap().stdout;
        listed.extend(more.as_bytes());
        fs::write(&starts, "").unwrap();
        let mut asked = codemap(root, &["affected", "--stdin"]);
        asked.env("PATH", format!("{}:{path}", tools.path().display()));
        let asked = asked.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut asked = asked.spawn().unwrap();
        asked.stdin.take().unwrap().write_all(&listed).unwrap();
        let done = asked.wait_with_output().unwrap();
        let said = String::from_utf8(done.stderr).unwrap();
        (done.status.success(), said, fs::read(&starts).unwrap().len())
    };
    let (is_right, said, for_one) = count(&["one.ts"], "");
    assert!(is_right && for_one > 0, "{for_one} {said}");
    let mut all: Vec<&str> = many.iter().map(String::as_str).collect();
    all.extend(quoted);
    let (is_right, said, for_all) = count(&all, "");
    assert!(is_right && !said.contains("there is no file"), "{said}");
    assert_eq!(for_all, for_one, "Git starts as often for {} files", all.len());
    let (is_right, said, for_wrong) = count(&all, "many/250.ts\n");
    assert!(!is_right && said.contains("there is no file `many/250.ts`"), "{said}");
    let (is_right, _, for_one_wrong) = count(&[], "many/250.ts\n");
    assert!(!is_right);
    // Once for the latest commits, and once for all.
    assert_eq!(for_wrong, for_one_wrong + 1);
}

/// Windows lets nobody delete the folder in which a program works. Elsewhere it is
/// gone, and the server and its runs have to do without it.
#[test]
fn the_folder_in_which_a_server_started_can_be_deleted() {
    let top = tempfile::tempdir().unwrap();
    let [project, start] = ["project", "start"].map(|name| top.path().join(name));
    fs::create_dir(&project).unwrap();
    fs::create_dir(&start).unwrap();
    fs::write(project.join("a.css"), "").unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
    command
        .current_dir(&start)
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .env_remove("CODEMAP_WATCH")
        .args(["--root", "../project", "mcp"]);
    let mut server = Mcp::start_as(command);
    server.ask(1, PATHS);
    assert!(server.receive_text(1).contains("a.css"));

    fs::remove_dir(&start).unwrap();
    assert!(!start.exists());
    fs::write(project.join("b.css"), "").unwrap();
    server.ask(2, PATHS);
    assert!(server.receive_text(2).contains("b.css"));
}

/// `git diff --name-only` names the folder of a submodule that has moved on.
#[test]
fn files_of_a_submodule_have_importers() {
    let folder = project();
    let root = folder.path();
    let library = root.join("library");
    fs::create_dir(&library).unwrap();
    fs::write(library.join("x.ts"), "export const x = 1;\n").unwrap();
    fs::write(library.join("old.ts"), "").unwrap();
    fs::write(root.join("a.test.ts"), "import { x } from './library/x';\nx;\n").unwrap();
    for place in [&library, root] {
        git(place, &["init", "-q"]);
        git(place, &["add", "-A"]);
        git(place, &["commit", "-qm", "one"]);
    }
    fs::remove_file(library.join("old.ts")).unwrap();
    let mut mcp = Mcp::start_with(root, &["mcp", "--no-watch"]);
    for path in ["library", "library/x.ts"] {
        let (is_right, said) = affected(root, &[path]);
        assert!(is_right && said.contains("1 test file imports"), "{path}: {said}");
        assert!(!said.contains("there is no file"), "{path}: {said}");
        mcp.ask_tool(1, "affected", &json!({ "paths": [path] }));
        let text = mcp.receive().to_string();
        assert!(text.contains("a.test.ts"), "{path}: {text}");
    }
    let (is_right, said) = affected(root, &["library/old.ts"]);
    assert!(is_right && said.contains("nobody can tell"), "{said}");
}

#[test]
fn a_deleted_file_is_never_refused() {
    let folder = project();
    let root = folder.path();
    fs::write(root.join("used.ts"), "export const a = 1;\n").unwrap();
    fs::write(root.join("a.test.ts"), "import { a } from './used';\na;\n").unwrap();
    fs::write(root.join("alone.ts"), "").unwrap();
    for has_repository in [false, true] {
        if has_repository {
            git(root, &["init", "-q"]);
        }
        assert!(codemap(root, &["--full"]).output().unwrap().status.success());
        for (path, doubts) in [("used.ts", false), ("alone.ts", true)] {
            let file = root.join(path);
            let text = fs::read(&file).unwrap();
            fs::remove_file(&file).unwrap();
            let (is_right, said) = affected(root, &[path]);
            assert!(is_right, "{path}: {said}");
            assert_eq!(said.contains("nobody can tell"), doubts, "{path}: {said}");
            fs::write(&file, text).unwrap();
        }
    }
}

#[test]
fn a_path_that_was_never_there_is_no_calm_answer() {
    let folder = project();
    let root = folder.path();
    let commit = |message| {
        git(root, &["add", "-A"]);
        git(root, &["commit", "-qm", message]);
    };
    fs::create_dir_all(root.join("packages/one/src")).unwrap();
    fs::write(root.join("packages/one/package.json"), "{}").unwrap();
    fs::write(root.join("packages/one/src/save.ts"), "export const a = 1;\n").unwrap();
    fs::write(root.join("gone.ts"), "").unwrap();
    git(root, &["init", "-q", "-b", "main"]);
    commit("one");
    fs::remove_file(root.join("gone.ts")).unwrap();
    commit("two");
    git(root, &["checkout", "-qb", "side"]);
    fs::write(root.join("short-lived.ts"), "").unwrap();
    commit("three");
    fs::remove_file(root.join("short-lived.ts")).unwrap();
    commit("four");
    git(root, &["checkout", "-q", "main"]);
    git(root, &["merge", "-q", "--no-ff", "side"]);
    git(root, &["branch", "-qD", "side"]);

    for known in ["a.css", "packages", "gone.ts", "short-lived.ts"] {
        let (is_right, said) = affected(root, &[known]);
        assert!(is_right, "{known}: {said}");
    }
    // As `git diff --name-only` writes them, which counts from the top.
    let package = root.join("packages/one");
    fs::create_dir(package.join(".codemap")).unwrap();
    fs::write(package.join(".codemap/config.json"), "{}").unwrap();
    for known in ["src/save.ts", "packages/one/src/save.ts", "a.css", "gone.ts"] {
        let (is_right, said) = affected(&package, &[known]);
        assert!(is_right, "{known}: {said}");
    }

    let unknown = "codemap affected: there is no file";
    let why = "It isn't on the disk or in the index, and Git doesn't know it.";
    for (paths, hint) in [
        (vec!["src/save.ts"], " Did you mean `packages/one/src/save.ts`?"),
        (vec!["a.css", "a.cs"], " Did you mean `a.css`?"),
        (vec!["nothing/like/this.py"], ""),
    ] {
        let path = paths.last().unwrap();
        let expected = format!("{unknown} `{path}`. {why}{hint}");
        let (is_right, said) = affected(root, &paths);
        assert!(!is_right && said.ends_with(&format!("{expected}\n")), "{said}");
        let mut mcp = Mcp::start_with(root, &["mcp", "--no-watch"]);
        mcp.ask_tool(1, "affected", &json!({ "paths": paths }));
        let reply = mcp.receive();
        assert_eq!(reply["result"]["isError"], true, "{reply}");
        assert!(reply["result"]["content"][0]["text"].as_str().unwrap().contains(&expected));
    }

    git(root, &["worktree", "add", "-q", "-b", "other", ".codemap/other"]);
    let (is_right, said) = affected(root, &[".codemap/other/a.css"]);
    assert!(!is_right && said.contains("belongs to another checkout"), "{said}");

    // A clone without its history can't know.
    let clone = root.join(".codemap/clone");
    let from = format!("file://{}", root.display());
    git(root, &["clone", "-q", "--depth", "1", &from, clone.to_str().unwrap()]);
    let (is_right, said) = affected(&clone, &["nope.ts"]);
    assert!(is_right && said.contains("nobody can tell whether there was one"), "{said}");
    let (_, said) = affected(&clone, &["a.css"]);
    assert!(!said.contains("nobody can tell"), "{said}");
}

#[test]
fn an_answer_without_end_does_not_fill_the_memory() {
    const ROWS: &str = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i, 'the same text in every row' AS a FROM n";
    let folder = project();
    let mut mcp = Mcp::start(folder.path());
    mcp.ask(1, ROWS);
    let text = mcp.receive_text(1);
    assert!(text.contains("This answer has more than 32 MB"), "{}", &text[..200]);
    mcp.ask_tool(2, "query_batch", &json!({ "statements": [ROWS, "SELECT 1 AS n"] }));
    let text = mcp.receive_text(2);
    assert!(text.contains("This answer has more than 32 MB"), "{}", &text[..200]);
    assert!(text.contains(r#"[{"n":1}]"#), "{text}");
}

/// An index that isn't updated knows old lines, and now they can belong to
/// something else.
#[test]
fn a_changed_file_gives_the_code_of_the_right_symbol() {
    let folder = project();
    let root = folder.path();
    let wanted = "export function wanted() {\n  return 1;\n}\n";
    let other = "export function other() {\n  return 2;\n}\n";
    let caller = "import { wanted } from \"./a\";\nexport const call = () => wanted();\n";
    let file = root.join("a.ts");
    fs::write(&file, format!("{wanted}{other}")).unwrap();
    fs::write(root.join("b.ts"), caller).unwrap();
    assert!(codemap(root, &["--full"]).output().unwrap().status.success());
    fs::write(root.join(".codemap/config.json"), r#"{ "autoIndex": false }"#).unwrap();
    let mut mcp = Mcp::start_with(root, &["mcp", "--no-watch"]);
    let mut check = |line: u32, source: Value, note: Value| {
        for (tool, arguments, list) in [
            ("show", json!({ "name": "wanted", "source": true }), "/matches/0"),
            ("explore", json!({ "names": ["wanted"] }), "/snippets/0"),
            ("trace", json!({ "from": "call", "to": "wanted" }), "/snippets/1"),
        ] {
            mcp.ask_tool(1, tool, &arguments);
            let answer: Value = serde_json::from_str(&mcp.receive_text(1)).unwrap();
            let found = answer.pointer(list).unwrap();
            assert_eq!(found["name"], "wanted", "{tool}: {answer}");
            assert_eq!(found["line_start"], line, "{tool}: {found}");
            assert_eq!(found["source"], source, "{tool}: {found}");
            assert_eq!(found["note"], note, "{tool}: {found}");
            assert_eq!(found["stale"], true, "{tool}: {found}");
        }
        mcp.ask_tool(1, "context", &json!({ "include_snippets": true }));
        let answer: Value = serde_json::from_str(&mcp.receive_text(1)).unwrap();
        let hub = answer.pointer("/start_here/hub_leaders/0").unwrap_or_else(|| panic!("{answer}"));
        let found = hub["signatures"].as_array().unwrap();
        let found = found.iter().find(|one| one["name"] == "wanted").unwrap();
        let first_line = source.as_str().and_then(|source| source.split('\n').next());
        assert_eq!(found["snippet"].as_str(), first_line, "{found}");
        assert_eq!(found["note"], note, "{found}");
        assert_eq!(found["stale"], true, "{found}");
    };
    fs::write(&file, format!("{other}{wanted}")).unwrap();
    check(4, wanted.trim_ascii_end().into(), Value::Null);
    fs::write(&file, format!("{other}{other}")).unwrap();
    let why = "a.ts has changed since the last index, and has no function `wanted` any more.";
    check(1, Value::Null, why.into());
    let printed = codemap(root, &["show", "wanted", "--source"]).output().unwrap();
    let printed = String::from_utf8(printed.stdout).unwrap();
    assert_eq!(printed, format!("a.ts:1-3 [STALE]\n  wanted()\n{why}\n"));
}

#[test]
fn a_move_needs_consent_and_says_the_same_as_the_command() {
    let folder = project();
    let root = folder.path();
    fs::write(root.join("a.ts"), "export const a = 1;\n").unwrap();
    fs::write(root.join("b.ts"), "import { a } from './a';\na;\n").unwrap();
    let mut mcp = Mcp::start(root);
    let mut ask = |id: u32, more: Value| {
        let mut arguments = json!({ "from": "a.ts", "to": "lib/a.ts" });
        arguments.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        mcp.ask_tool(id, "move", &arguments);
        mcp.receive_text(id)
    };
    let refused = ask(1, json!({}));
    assert!(refused.contains("codemap move: this tool writes files."), "{refused}");
    let from_command = |args: &[&str]| -> Value {
        let args = [&["move", "a.ts", "lib/a.ts", "--json"], args].concat();
        serde_json::from_slice(&codemap(root, &args).output().unwrap().stdout).unwrap()
    };
    let without_news = |answer: &str| -> Value {
        let mut answer: Value = serde_json::from_str(answer).unwrap();
        answer.as_object_mut().unwrap().remove("index_freshness");
        answer
    };
    let dry = from_command(&["--dry-run"]);
    assert_eq!(without_news(&ask(2, json!({ "dry_run": true }))), dry);
    assert!(root.join("a.ts").exists());
    let mut expected = dry;
    expected["mode"] = "apply".into();
    expected["applied"] = true.into();
    assert_eq!(without_news(&ask(3, json!({ "yes": true }))), expected);
    assert_eq!(
        fs::read_to_string(root.join("b.ts")).unwrap(),
        "import { a } from './lib/a';\na;\n"
    );
    assert!(!root.join("a.ts").exists() && root.join("lib/a.ts").exists());
    let symbol = json!({ "from": "lib/a.ts#a", "to": "c.ts", "keep_export": true, "yes": true });
    assert!(ask(4, symbol).contains(r#""symbol":"a""#));
    assert_eq!(fs::read_to_string(root.join("c.ts")).unwrap(), "export const a = 1;\n");
    assert_eq!(fs::read_to_string(root.join("lib/a.ts")).unwrap(), "export { a } from \"../c\";\n");
}

#[test]
fn the_next_question_after_a_move_knows_it() {
    for options in [&["mcp"][..], &["mcp", "--no-watch"]] {
        let folder = project();
        let root = folder.path();
        fs::write(root.join("a.ts"), "export const a = 1;\n").unwrap();
        fs::write(root.join("b.ts"), "import { a } from './a';\na;\n").unwrap();
        fs::write(root.join(".gitignore"), ".codemap\n").unwrap();
        git(root, &["init", "-q"]);
        git(root, &["add", "-A"]);
        git(root, &["commit", "-qm", "a"]);
        fs::write(root.join("a.ts"), "export const a = 1;\nexport const c = 1;\n").unwrap();
        let mut mcp = Mcp::start_with(root, options);
        let mut ask = |tool: &str, arguments: Value| {
            mcp.ask_tool(1, tool, &arguments);
            mcp.receive_text(1)
        };
        let mut now = "a.ts".to_owned();
        for new in ["lib/a.ts", "src/deep/a.ts", "a.ts"] {
            // It compares with an index of the last commit.
            assert!(ask("changes", json!({})).contains("`c`"));
            let said = ask("move", json!({ "from": now, "to": new, "yes": true }));
            assert!(said.contains(r#""applied":true"#), "{said}");
            let rows =
                ask("query", json!({ "sql": "SELECT file_path, resolved_path FROM imports" }));
            assert!(rows.contains(&format!(r#""b.ts","resolved_path":"{new}""#)), "{rows}");
            now = new.to_owned();
        }
    }
}

#[test]
fn an_agent_asks_what_the_update_of_a_package_reaches() {
    let folder = project();
    for (path, text) in [
        ("package.json", r#"{ "dependencies": { "money": "1" } }"#),
        ("a.test.ts", "import \"money\";\n"),
        ("b.test.ts", "export {};\n"),
    ] {
        fs::write(folder.path().join(path), text).unwrap();
    }
    let mut server = Mcp::start(folder.path());
    server.ask_tool(1, "affected", &json!({ "packages": ["money"] }));
    let answer = server.receive()["result"]["content"].to_string();
    assert!(answer.contains("1 test file imports `money`"), "{answer}");
    assert!(answer.contains("a.test.ts") && !answer.contains("b.test.ts"), "{answer}");
    server.ask_tool(2, "affected", &json!({ "packages": ["moneys"] }));
    assert!(server.receive_text(2).contains("Did you mean `money`?"));
}
