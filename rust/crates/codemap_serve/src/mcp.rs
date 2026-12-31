//! MCP over stdin and stdout: one JSON message on each line.
//! <https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio>

use std::io::{self, BufRead, Read, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use codemap_agents::MCP_INSTRUCTIONS;
use codemap_answers::ErrorAnswer;
use codemap_project::{Refusal, VERSION};
use codemap_text::js;
use serde_json::{Map, Value, json};

use crate::answer::{Answer, Body, Failure, with_member};
use crate::life;
use crate::resources;
use crate::server::{Project, Server};
use crate::stop::Stop;
use crate::tools::{self, Tool};
use crate::turns::Turns;

/// The newest first. A client with another one gets the newest.
const PROTOCOLS: [&str; 5] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

/// A larger message ends the server. As much as `verify` takes over HTTP, and
/// some room around it.
const LONGEST_MESSAGE: u64 = 17 * 1024 * 1024;

/// So many calls are answered at once, however many a client sends. One that
/// waits for the index counts too, so it isn't about the processors.
const MOST_AT_ONCE: usize = 8;

/// So many more may wait. A client that sends calls without end would fill the
/// memory.
const MOST_WAITING: usize = 200;

const RECIPE: &str = "codemap://recipes/";
const FILE: &str = "codemap://files/";

const INVALID_PARAMS: i64 = -32602;
const METHOD_NOT_FOUND: i64 = -32601;
const INTERNAL_ERROR: i64 = -32603;
const BUSY: i64 = -32000;

/// Answers until the client leaves.
pub fn run(project: Project) -> Result<(), Refusal> {
    let server = Server::start(project, "codemap mcp", "")?;
    life::on_end_of_parent(|| server.end("parent process exited", Duration::ZERO));
    let session: &'static Session = Box::leak(Box::new(Session {
        server,
        tools: tools::chosen(),
        running: Mutex::default(),
        turns: Turns::new(MOST_AT_ONCE),
    }));
    let mut input = io::stdin().lock();
    let reason = loop {
        let mut line = Vec::new();
        match input.by_ref().take(LONGEST_MESSAGE).read_until(b'\n', &mut line) {
            Err(error) => break format!("client stdin failed ({error})"),
            Ok(0) => break "client stdin closed".to_owned(),
            Ok(_) if line.last() == Some(&b'\n') => session.receive(&line),
            Ok(length) if length as u64 == LONGEST_MESSAGE => {
                break format!("a message has more than {LONGEST_MESSAGE} bytes");
            }
            // The last line of a client that left has no end.
            Ok(_) => {}
        }
    };
    server.finish(&reason);
    Ok(())
}

struct Session {
    server: &'static Server,
    tools: Vec<&'static Tool>,
    /// The calls that a client may cancel, by the id of their request.
    running: Mutex<Vec<(Value, Stop)>>,
    turns: Turns,
}

/// An error of the protocol, not of a tool.
struct Refused {
    code: i64,
    message: String,
}

impl Refused {
    fn invalid(message: &str) -> Self {
        Self { code: INVALID_PARAMS, message: format!("MCP error {INVALID_PARAMS}: {message}") }
    }
}

impl Session {
    /// What isn't a message of the protocol is ignored, because nobody knows
    /// who waits for an answer.
    fn receive(&'static self, line: &[u8]) {
        let Ok(Value::Object(mut message)) = serde_json::from_slice(line) else { return };
        let Some(Value::String(method)) = message.shift_remove("method") else { return };
        let params = match message.shift_remove("params") {
            Some(Value::Object(params)) => params,
            None => Map::new(),
            Some(_) => return,
        };
        if message.get("jsonrpc") != Some(&json!("2.0")) {
            return;
        }
        match message.shift_remove("id") {
            Some(id) if id.is_string() || id.is_i64() || id.is_u64() => {
                self.request(id, &method, params);
            }
            None if method == "notifications/cancelled" => {
                if let Some(id) = params.get("requestId") {
                    self.cancel(id);
                }
            }
            _ => {}
        }
    }

    fn request(&'static self, id: Value, method: &str, mut params: Map<String, Value>) {
        let result = match method {
            "initialize" => Ok(self.hello(&params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(self.list_tools()),
            "resources/list" => Ok(resources::list(&self.server.own.catalog())),
            "resources/templates/list" => Ok(resources::templates()),
            "tools/call" => {
                let args = params.shift_remove("arguments");
                return self.in_background(id, move |stop| self.call(&params, args, stop));
            }
            "resources/read" => {
                return self.in_background(id, move |stop| self.read(&params, stop));
            }
            _ => Err(Refused { code: METHOD_NOT_FOUND, message: "Method not found".to_owned() }),
        };
        self.reply(&id, result);
    }

    fn running(&self) -> MutexGuard<'_, Vec<(Value, Stop)>> {
        self.running.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The reader goes on, so that it hears when the client cancels or leaves.
    fn in_background(
        &'static self,
        id: Value,
        work: impl FnOnce(Stop) -> Result<Value, Refused> + Send + 'static,
    ) {
        if self.turns.waiting() >= MOST_WAITING {
            let message = format!(
                "codemap mcp: {MOST_WAITING} calls wait already. Send this one again when some have their answer."
            );
            return self.reply(&id, Err(Refused { code: BUSY, message }));
        }
        let stop = Stop::default();
        self.running().push((id.clone(), stop.clone()));
        let running = self.server.life.begin(&stop);
        let answer = move || {
            // It may have been cancelled before its turn.
            let result = (!stop.is_set()).then(|| {
                let failed = |_| {
                    Err(Refused {
                        code: INTERNAL_ERROR,
                        message: "codemap mcp: this call failed. The log says more.".to_owned(),
                    })
                };
                catch_unwind(AssertUnwindSafe(|| work(stop.clone()))).unwrap_or_else(failed)
            });
            self.running().retain(|(running, other)| *running != id || !other.is(&stop));
            // The specification wants no answer to a call that was cancelled.
            if let Some(result) = result.filter(|_| !stop.is_set()) {
                self.reply(&id, result);
            }
            drop(running);
        };
        self.turns.give(answer);
    }

    fn cancel(&self, id: &Value) {
        for (_, stop) in self.running().iter().filter(|(running, _)| running == id) {
            stop.set();
        }
    }

    fn reply(&'static self, id: &Value, result: Result<Value, Refused>) {
        let reply = match result {
            Ok(result) => json!({ "result": result, "jsonrpc": "2.0", "id": id }),
            Err(Refused { code, message }) => {
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
            }
        };
        let mut output = io::stdout().lock();
        let sent = writeln!(output, "{reply}").and_then(|()| output.flush());
        drop(output);
        if sent.is_err_and(|error| error.kind() == io::ErrorKind::BrokenPipe) {
            // Not here, because the end waits for this call.
            thread::spawn(|| self.server.end("client stdout broken pipe", Duration::ZERO));
        }
    }

    fn hello(&self, params: &Map<String, Value>) -> Value {
        let asked = params.get("protocolVersion").and_then(Value::as_str);
        let protocol = PROTOCOLS.into_iter().find(|version| Some(*version) == asked);
        let Server { root, is_above_here, .. } = self.server;
        let place = if *is_above_here {
            format!(
                "The project is {}, a folder above the one this server started in. Paths in arguments and answers count from there.\n\n",
                root.display()
            )
        } else {
            String::new()
        };
        json!({
            "protocolVersion": protocol.unwrap_or(PROTOCOLS[0]),
            "capabilities": { "tools": { "listChanged": true }, "resources": { "listChanged": true } },
            "serverInfo": { "name": "codemap", "version": VERSION },
            "instructions": format!("{place}{MCP_INSTRUCTIONS}"),
        })
    }

    fn list_tools(&self) -> Value {
        let tools: Vec<&Value> = self.tools.iter().map(|tool| tool.definition()).collect();
        json!({ "tools": tools })
    }

    /// Everything that goes wrong is an answer too, so that the agent reads it.
    fn call(
        &self,
        params: &Map<String, Value>,
        args: Option<Value>,
        stop: Stop,
    ) -> Result<Value, Refused> {
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return Err(Refused::invalid("tools/call needs the name of a tool"));
        };
        let refused = |reason: &str| failed(&format!("MCP error {INVALID_PARAMS}: {reason}"));
        let Some(tool) = self.tools.iter().find(|tool| tool.name() == name) else {
            return Ok(refused(&format!("Tool {name} not found")));
        };
        let mut args = args.unwrap_or_else(|| json!({}));
        if let Some(args) = args.as_object_mut() {
            // Gemini CLI adds this to the arguments of every tool:
            // https://github.com/google-gemini/gemini-cli/issues/27403
            args.shift_remove("wait_for_previous");
        }
        let args = match self.server.check(tool, args) {
            Ok(args) => args,
            Err(issues) => {
                return Ok(refused(&format!(
                    "Input validation error: Invalid arguments for tool {name}: {}",
                    issues.for_mcp()
                )));
            }
        };
        Ok(match self.server.answer(tool, args, stop) {
            Ok(answer) => {
                let blocks: Vec<Value> =
                    blocks(answer, name == "gate").iter().map(|text| block(text)).collect();
                json!({ "content": blocks })
            }
            Err(Failure { message, .. }) => failed(&js::stringify(&ErrorAnswer { error: message })),
        })
    }

    fn read(&self, params: &Map<String, Value>, stop: Stop) -> Result<Value, Refused> {
        let Some(uri) = params.get("uri").and_then(Value::as_str) else {
            return Err(Refused::invalid("resources/read needs the uri of a resource"));
        };
        match self.server.read(uri, stop) {
            Ok(Some(resource)) => Ok(json!({
                "contents": [
                    { "uri": uri, "mimeType": resource.content_type, "text": resource.text },
                ],
            })),
            Ok(None) if uri.starts_with(RECIPE) => {
                let id = &uri[RECIPE.len()..];
                let message = format!(
                    "codemap: unknown recipe \"{id}\". Read codemap://recipes for the catalog."
                );
                Err(Refused { code: INTERNAL_ERROR, message })
            }
            Ok(None) if uri.starts_with(FILE) => {
                let message = format!("codemap: unknown file resource \"{uri}\".");
                Err(Refused { code: INTERNAL_ERROR, message })
            }
            Ok(None) => Err(Refused::invalid(&format!("Resource {uri} not found"))),
            Err(Failure { message, .. }) => Err(Refused { code: INTERNAL_ERROR, message }),
        }
    }
}

fn block(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

fn failed(text: &str) -> Value {
    json!({ "content": [block(text)], "isError": true })
}

/// The answer, and what belongs to it, in blocks of their own. An object takes
/// its freshness in, unless it `keeps_shape`.
fn blocks(answer: Answer, keeps_shape: bool) -> Vec<String> {
    let Answer { body, notes, freshness, has_news } = answer;
    let freshness = freshness.map(|freshness| js::stringify(&freshness));
    let mut blocks = Vec::new();
    let mut left = freshness.as_deref();
    match body {
        Body::Text { text, .. } => {
            left = left.filter(|_| has_news);
            blocks.push(text);
        }
        Body::Whole(json) => {
            left = None;
            blocks.push(json);
        }
        Body::Json(json) => {
            blocks.extend(notes.intro.clone());
            let merged = left
                .filter(|_| !keeps_shape)
                .and_then(|freshness| with_member(&json, "index_freshness", freshness));
            if merged.is_some() {
                left = None;
            }
            blocks.push(merged.unwrap_or(json));
        }
    }
    blocks.extend(left.map(|freshness| format!("@codemap/index_freshness\n{freshness}")));
    blocks.extend(notes.blocks());
    blocks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_object_holds_its_freshness_and_a_list_has_it_beside() {
        let json = |text: &str| Answer::json(text.to_owned());
        assert_eq!(blocks(json(r#"{"count":1}"#), false), [r#"{"count":1}"#]);
        assert_eq!(blocks(json("[]"), false), ["[]"]);
        let mut answer = json("[]");
        answer.notes.intro = Some("Nothing".to_owned());
        answer.notes.actions = Some(json!([{ "type": "a" }]));
        let expected = ["Nothing", "[]", "@codemap/actions\n[{\"type\":\"a\"}]"];
        assert_eq!(blocks(answer, false), expected);
    }
}
