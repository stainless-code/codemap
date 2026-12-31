//! Every answer that is JSON has the type that the npm package publishes for it.
//! A command or a tool without an example here fails the test.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::Duration;

use codemap_types::Checker;
use project::{Step, codemap};
use serde_json::{Value, json};

/// Functions, a class, a cycle, tests, a package and a gate that fails.
fn project() -> (tempfile::TempDir, std::path::PathBuf) {
    let before = json!({
        "write": {
            "package.json": r#"{ "name": "sample", "exports": "./src/index.ts", "dependencies": { "left-pad": "1.0.0" } }"#,
            "src/index.ts": "export { save } from './save';\nexport { gone } from './gone';\n",
            "src/gone.ts": "export const gone = 1;\n",
            "src/save.ts": "import { user } from './user';\nimport pad from 'left-pad';\nimport './missing';\n/** @deprecated Use `Store`. */\nexport function save(a: number) {\n  return pad(a) + user;\n}\nexport class Store {\n  save() {\n    return save(1);\n  }\n}\n",
            "src/user.ts": "import { save } from './save';\nexport const user = 1;\nexport function run() {\n  [1].map(save);\n  return save(2);\n}\n",
            "src/save.test.ts": "import { save } from './save';\nit('saves', () => save(1));\n",
            "src/style.css": ":root { --a: red; }\n",
            "coverage/lcov.info": "SF:src/save.ts\nDA:5,1\nDA:6,1\nDA:9,0\nend_of_record\n",
            ".gitignore": "coverage\n",
            ".codemap/config.json": r#"{ "gates": [
                { "name": "cycles", "recipe": "import-cycles", "level": "warning", "max": 0 },
                { "name": "broken", "sql": "SELECT nope", "level": "note" }
            ] }"#,
        },
        "commitAllAt": "2026-01-01T00:00:00Z",
    });
    let now = json!({
        "write": {
            "package.json": r#"{ "name": "sample", "exports": "./src/index.ts" }"#,
            "src/index.ts": "export { save } from './save';\n",
            "src/new.ts": "import { run } from './user';\nexport function added(a: number) {\n  return a ? run() : 0;\n}\n",
            "src/user.ts": "import { save } from './save';\nimport { added } from './new';\nexport const user = 1;\nexport function run(b = 1) {\n  added(b);\n  [1].map(save);\n  return save(b);\n}\n",
            ".codemap/config.json": r#"{ "gates": [
                { "name": "cycles", "recipe": "import-cycles", "level": "error", "max": 0, "message": "Split the files." },
                { "name": "broken", "sql": "SELECT nope", "level": "warning" }
            ] }"#,
            "edits.json": r#"[{ "file_path": "src/save.ts", "line_start": 6, "before_pattern": "pad", "after_pattern": "pad" }, { "file_path": "src/save.ts", "line_start": 1, "before_pattern": "nope", "after_pattern": "x" }]"#,
        },
    });
    let (folder, root) = project::make(true);
    for step in [before, now] {
        serde_json::from_value::<Step>(step).unwrap().apply(&root);
    }
    (folder, root)
}

/// One line for each example, in an order in which they work.
const COMMANDS: &str = "
    version --json
    ingest-coverage coverage/lcov.info --json
    affected --json
    affected --json --with-summary
    apply --rows edits.json --dry-run --json
    apply deprecated-symbols --dry-run --json
    changes --base HEAD --json
    context
    context --include-snippets --for refactor
    explore save run
    explore Store.save --budget-chars 200
    file src/save.ts
    gate --json
    gate --json --base HEAD
    gate --init --json
    gate --list --json
    impact save --json
    impact src/save.ts --json --direction both
    impact Store.save --json --depth 1
    move src/user.ts src/lib/user.ts --dry-run --json
    move src/index.ts src/main.ts --dry-run --json
    pr-comment changes.json --json
    query --json --recipe fan-in
    query --json --recipe rename-preview --params old=save,new=store
    query --json --recipe fan-in --position --base HEAD
    query --json --recipe fan-in --with-row-keys
    query --json --recipe fan-in --save-baseline
    query --baselines --json
    query --json --recipe fan-in --baseline
    query --json --recipe fan-in --baseline --summary
    query --drop-baseline fan-in --json
    query --recipe fan-in --format badge --badge-style json
    query --recipe deprecated-symbols --format codeclimate
    query --recipe rename-preview --params old=save,new=store --format diff-json
    query --json --recipe deprecated-symbols --group-by directory
    query --json --recipe deprecated-symbols --group-by directory --summary
    query --json --recipe fan-in --summary
    query --json --recipe find-references --params name=save --print-plan
    query --json --recipe unimported-exports --print-plan
    query batch --file batch.json
    recipes --json
    rename save store --dry-run --json
    schema
    search save --json -C 1
    search SAVE --json
    show save --source --json
    show save --json
    trace --from run --to save
    trace --from save --to added
    verify --surface surface.json --doc citation.md --json
";

const BATCH: &str = r#"["SELECT path, NULL AS a, x'00' AS b, 1.5 AS c FROM files", { "sql": "SELECT 1", "summary": true }, { "sql": "SELECT path FROM files", "group_by": "directory" }, "SELECT nope"]"#;

#[test]
fn every_answer_has_its_published_type() {
    let types = Checker::default();
    let (_folder, root) = project();
    let mut wrong = Vec::new();
    let mut seen = BTreeSet::new();
    let run = |args: &[&str]| -> Value {
        let answer = codemap(&root, args);
        serde_json::from_str(&answer.out).unwrap_or_else(|_| panic!("{args:?}: {answer:?}"))
    };
    fs::write(root.join("batch.json"), BATCH).unwrap();
    fs::write(root.join("changes.json"), run(&["changes", "--json"]).to_string()).unwrap();
    run(&["query", "--json", "--recipe", "fan-in", "--surface", "surface.json"]);
    let surface: Value =
        serde_json::from_slice(&fs::read(root.join("surface.json")).unwrap()).unwrap();
    let signal = surface["rows"][0]["signal_id"].as_str().unwrap();
    fs::write(root.join("citation.md"), format!("{signal} sig_1 sig_{}", "0".repeat(32))).unwrap();
    seen.insert("query --surface <file>".to_owned());
    wrong.extend(types.problems("query --surface <file>", &surface));

    for line in COMMANDS.split('\n').map(str::trim_ascii).filter(|line| !line.is_empty()) {
        let args: Vec<&str> = line.split(' ').collect();
        let command = types.command_of(&args).unwrap();
        let answer = run(&args);
        assert!(answer.get("error").is_none(), "codemap {line}: {answer}");
        let problems = types.problems(command, &answer);
        wrong.extend(problems.iter().map(|problem| format!("codemap {line}: {problem}")));
        seen.insert(command.to_owned());
    }
    for args in [&["query", "--json", "SELECT nope"][..], &["show", "SAVE", "--json"]] {
        wrong.extend(types.problems_of_part("ErrorAnswer", &run(args)));
    }

    let server = Server::start(&root);
    let health = server.send("GET", "/health", "");
    wrong.extend(types.problems("GET /health", &health));
    seen.insert("GET /health".to_owned());
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    let missing: Vec<&str> = types.commands().filter(|name| !seen.contains(*name)).collect();
    assert!(missing.is_empty(), "no example for {missing:?}");

    let tools = tools(&surface, signal);
    for (tool, args, command) in &tools {
        let mut answer = server.send("POST", &format!("/tool/{tool}"), &args.to_string());
        // The overview has it as a field of its own.
        if *tool != "context"
            && let Some(freshness) =
                answer.as_object_mut().and_then(|all| all.remove("index_freshness"))
        {
            wrong.extend(types.problems_of_part("IndexFreshness", &freshness));
        }
        let problems = types.problems(command, &answer);
        wrong.extend(problems.iter().map(|problem| format!("tool {tool}: {problem}")));
    }
    let listed = server.send("GET", "/tools", "");
    let listed = listed["tools"]
        .as_array()
        .unwrap_or_else(|| panic!("{listed}"))
        .iter()
        .map(|tool| tool["name"].as_str().unwrap());
    let missing: Vec<&str> =
        listed.filter(|name| !tools.iter().any(|(tool, ..)| tool == name)).collect();
    assert!(missing.is_empty(), "no example for the tools {missing:?}");
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// Each tool with arguments, and the command that gives the same answer.
fn tools(surface: &Value, signal: &str) -> Vec<(&'static str, Value, &'static str)> {
    let fan_in = json!({ "recipe": "fan-in" });
    let with = |name: &str, value: Value| {
        let mut args = fan_in.clone();
        args[name] = value;
        args
    };
    vec![
        ("affected", json!({ "paths": ["src/save.ts"] }), "affected"),
        ("apply", json!({ "recipe": "deprecated-symbols", "dry_run": true }), "apply"),
        ("changes", json!({ "base": "HEAD", "format": "json" }), "changes"),
        ("context", json!({ "include_snippets": true }), "context"),
        ("decision_surface", fan_in.clone(), "query --surface <file>"),
        ("explore", json!({ "names": ["save"] }), "explore"),
        ("gate", json!({}), "gate"),
        ("impact", json!({ "target": "save", "format": "json" }), "impact"),
        ("ingest_coverage", json!({ "path": "coverage/lcov.info" }), "ingest-coverage"),
        ("move", json!({ "from": "src/index.ts", "to": "lib/index.ts", "dry_run": true }), "move"),
        ("query", json!({ "sql": "SELECT * FROM symbols" }), "query"),
        ("query", json!({ "sql": "SELECT 1", "summary": true }), "query --summary"),
        ("query_batch", json!({ "statements": ["SELECT 1", "SELECT nope"] }), "query batch"),
        ("query_recipe", with("position", true.into()), "query"),
        ("query_recipe", with("group_by", "directory".into()), "query --group-by"),
        ("save_baseline", with("name", "a".into()), "query --save-baseline"),
        ("list_baselines", json!({}), "query --baselines"),
        ("query_recipe", with("baseline", "a".into()), "query --baseline"),
        ("drop_baseline", json!({ "name": "a" }), "query --drop-baseline"),
        ("search", json!({ "texts": ["save"], "format": "json" }), "search"),
        ("show", json!({ "name": "save", "source": true }), "show"),
        ("trace", json!({ "from": "run", "to": "save" }), "trace"),
        ("verify", json!({ "surface": surface, "cite": [signal] }), "verify"),
    ]
}

struct Server {
    process: Child,
    port: u16,
}

impl Server {
    fn start(root: &Path) -> Self {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let process = Command::new(env!("CARGO_BIN_EXE_codemap"))
            .args(["--root", root.to_str().unwrap(), "serve", "--no-watch"])
            .args(["--port", &port.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        Self { process, port }
    }

    /// It waits until the server listens.
    fn send(&self, method: &str, path: &str, body: &str) -> Value {
        let connect = |_| {
            let connected = TcpStream::connect(("127.0.0.1", self.port));
            connected.inspect_err(|_| thread::sleep(Duration::from_millis(10))).ok()
        };
        let mut stream = (0..2000).find_map(connect).expect("the server listens");
        let length = body.len();
        write!(
            stream,
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {length}\r\n\r\n{body}",
            self.port
        )
        .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        let (_, body) = answer.split_once("\r\n\r\n").unwrap();
        serde_json::from_str(body).unwrap_or_else(|_| panic!("{method} {path}: {answer}"))
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        drop(self.process.kill());
        drop(self.process.wait());
    }
}
