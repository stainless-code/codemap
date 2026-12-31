//! Asks an MCP server about small projects. What it has to answer comes from the
//! TypeScript version, which gets the same cases in `src/tool-cases.test.ts`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;
mod shown;

use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Stdio};
use std::sync::Mutex;
use std::thread;

use project::codemap;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use shown::without_folders;

#[derive(Deserialize)]
struct Case {
    name: String,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    #[serde(flatten)]
    change: project::Step,
    /// Runs before the calls, which say nothing here.
    #[serde(default)]
    runs_before: Vec<Vec<String>>,
    #[serde(default)]
    calls: Vec<Call>,
    /// What is in these files after the calls.
    #[serde(default)]
    files_after: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Call {
    tool: Option<String>,
    #[serde(default)]
    args: Map<String, Value>,
    /// A resource instead of a tool.
    resource_uri: Option<String>,
    /// What the client reads, one text for each block.
    is: Vec<String>,
    why_rust_differs: Option<String>,
}

#[test]
fn tools_answer_the_same_as_in_the_typescript_version() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("tools.json")).unwrap();
    let wrong = Mutex::new(Vec::new());
    thread::scope(|scope| {
        for case in &cases {
            scope.spawn(|| {
                let found = check(case);
                wrong.lock().unwrap().extend(found);
            });
        }
    });
    let wrong = wrong.into_inner().unwrap();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

fn check(case: &Case) -> Vec<String> {
    let (_folder, root) = project::make(true);
    let mut server = None;
    let mut wrong = Vec::new();
    for step in &case.steps {
        step.change.apply(&root);
        for args in &step.runs_before {
            assert_eq!(codemap(&root, args).code, Some(0), "{}", case.name);
        }
        // It may write its folder at once, which must not get into a commit.
        let server = server.get_or_insert_with(|| Server::start(&root));
        for call in &step.calls {
            let is: Vec<String> =
                server.ask(call).iter().map(|text| as_shown(text, &root)).collect();
            if is != call.is && call.why_rust_differs.is_none() {
                let asked = call.resource_uri.clone().unwrap_or_else(|| {
                    format!("{} {}", call.tool.as_deref().unwrap(), json!(call.args))
                });
                wrong.push(format!(
                    "{}: {asked}\n  is     {is:?}\n  should {:?}",
                    case.name, call.is
                ));
            }
        }
        for (path, should) in &step.files_after {
            let is = fs::read_to_string(root.join(path)).unwrap();
            if is != *should {
                wrong.push(format!("{}: {path}\n  is     {is:?}\n  should {should:?}", case.name));
            }
        }
    }
    wrong
}

struct Server {
    process: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Server {
    fn start(root: &Path) -> Self {
        let mut process = project::command_for(root, &["mcp", "--no-watch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let input = process.stdin.take().unwrap();
        let output = BufReader::new(process.stdout.take().unwrap());
        Self { process, input, output }
    }

    fn ask(&mut self, Call { tool, args, resource_uri, .. }: &Call) -> Vec<String> {
        let (method, params) = match resource_uri {
            None => ("tools/call", json!({ "name": tool, "arguments": args })),
            Some(uri) => ("resources/read", json!({ "uri": uri })),
        };
        let message = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        writeln!(self.input, "{message}").unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        let answer: Value = serde_json::from_str(&line).unwrap();
        if let Some(error) = answer.get("error") {
            let message = error["message"].as_str().unwrap().to_owned();
            return vec![format!("error {}", error["code"]), message];
        }
        let result = &answer["result"];
        let blocks = result.get("content").unwrap_or_else(|| &result["contents"]);
        let texts = blocks.as_array().unwrap().iter();
        let texts = texts.map(|block| block["text"].as_str().unwrap().to_owned());
        let failed = result.get("isError").map(|_| "isError".to_owned());
        failed.into_iter().chain(texts).collect()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        drop(self.process.kill());
        drop(self.process.wait());
    }
}

/// A recipe that the TypeScript version doesn't have.
const OWN_RECIPE: &str = r#"{"id":"remove-export-keyword","description":"Takes the word `export` away from what nobody imports."},"#;

/// Without the folder, the version, the times and the names of commits.
fn as_shown(text: &str, root: &Path) -> String {
    let version = format!("\"{}\"", env!("CARGO_PKG_VERSION"));
    let text = without_folders(text, &[(root, "<root>")]).replace(&version, "\"<version>\"");
    let text = text.replace(OWN_RECIPE, "");
    [
        (r#"("(?:elapsed_ms|created_at|last_run_at)":\s*)\d+"#, "${1}0"),
        (r#""[0-9a-f]{40}""#, "\"<commit>\""),
        (r" (at|is) [0-9a-f]{7}\b", " $1 <commit>"),
    ]
    .into_iter()
    .fold(text, |text, (pattern, shown)| {
        Regex::new(pattern).unwrap().replace_all(&text, shown).into_owned()
    })
}
