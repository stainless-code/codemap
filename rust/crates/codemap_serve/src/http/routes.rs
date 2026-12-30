use codemap_answers::{ANSWER_FORMAT, ErrorAnswer};
use codemap_db::open_read_only;
use codemap_index::Freshness;
use codemap_project::VERSION;
use codemap_text::{js, removed_message};
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::{Value, json};

use super::access::Access;
use super::request::Request;
use crate::answer::{Answer, Body, Failure, JSON, freshness_headers, with_member};
use crate::resources::{self, unknown};
use crate::server::Server;
use crate::stop::Stop;
use crate::tools::{Tool, check};

/// Seconds after which it makes sense to ask again.
const RETRY_AFTER: &str = "5";

#[derive(Debug)]
pub(super) struct Response {
    pub(super) status: u16,
    pub(super) headers: Vec<(&'static str, String)>,
    pub(super) body: Vec<u8>,
}

impl Response {
    fn new(status: u16, content_type: &str, body: String) -> Self {
        let headers = vec![
            ("Content-Type", content_type.to_owned()),
            ("X-Codemap-Version", VERSION.to_owned()),
        ];
        Self { status, headers, body: body.into_bytes() }
    }

    fn json(body: &Value) -> Self {
        Self::new(200, JSON, js::stringify(body))
    }

    pub(super) fn error(status: u16, message: impl Into<String>) -> Self {
        let mut response =
            Self::new(status, JSON, js::stringify(&ErrorAnswer { error: message.into() }));
        if status == 503 {
            response.headers.push(("Retry-After", RETRY_AFTER.to_owned()));
        }
        response
    }
}

impl From<Failure> for Response {
    fn from(Failure { status, message }: Failure) -> Self {
        Self::error(status, message)
    }
}

/// How long the body of a request may be.
pub(super) fn body_limit(request: &Request) -> usize {
    let tool = request.path.strip_prefix("/tool/").and_then(Tool::find);
    tool.map_or(Tool::BODY_LIMIT, Tool::body_limit)
}

/// `body` is the limit if there was more.
pub(super) fn answer(
    server: &'static Server,
    access: &Access,
    request: &Request,
    body: Result<Vec<u8>, usize>,
    stop: &Stop,
) -> Response {
    if let Some(reason) = access.refuse(request) {
        return Response::error(403, format!("codemap serve: {reason}"));
    }
    let Request { method, path, .. } = request;
    if (&**method, &**path) == ("GET", "/health") {
        return health(server);
    }
    if !access.has_token(request) {
        return Response::error(
            401,
            "codemap serve: missing or invalid Authorization: Bearer <token>.",
        );
    }
    match (&**method, &**path) {
        ("GET", "/tools") => {
            let tools: Vec<Value> = Tool::all().iter().map(Tool::summary).collect();
            Response::json(&json!({ "tools": tools }))
        }
        ("GET", "/resources") => Response::json(&resources::list_for_http(&server.catalog())),
        ("GET", path) if path.starts_with("/resources/") => {
            resource(server, &path["/resources/".len()..], stop)
        }
        ("POST", path) if path.starts_with("/tool/") => {
            tool(server, &path["/tool/".len()..], body, stop)
        }
        _ => Response::error(404, format!("codemap serve: no route for {method} {path}.")),
    }
}

fn freshness_of(server: &Server) -> Option<Freshness> {
    let config = server.settings.without_running().ok()?;
    let mut freshness = Freshness::read(&open_read_only(&config.database).ok()?, &config).ok()?;
    server.index.watch.describe(&mut freshness, false);
    Some(freshness)
}

/// Whether the server is there, and how its index stands to the files.
#[derive(Debug, JsonSchema, Serialize)]
pub struct Health {
    ok: bool,
    /// Of codemap.
    version: &'static str,
    /// Of the JSON that it sends.
    answer_format: u32,
    /// Not without an index.
    #[serde(skip_serializing_if = "Option::is_none")]
    index_freshness: Option<Freshness>,
}

fn health(server: &Server) -> Response {
    let health = Health {
        ok: true,
        version: VERSION,
        answer_format: ANSWER_FORMAT,
        index_freshness: freshness_of(server),
    };
    let mut response = Response::new(200, JSON, js::stringify(&health));
    response.headers.extend(health.index_freshness.iter().flat_map(freshness_headers));
    response
}

fn resource(server: &'static Server, encoded: &str, stop: &Stop) -> Response {
    let Some(uri) = percent_decoded(encoded) else {
        return Response::error(400, "codemap serve: invalid percent-encoding in resource URI.");
    };
    let read = server.call(stop.clone()).and_then(|call| resources::read(server, &uri, &call));
    match read {
        Ok(Some(resource)) => Response::new(200, resource.content_type, resource.text),
        Ok(None) => Response::error(
            404,
            format!("codemap serve: {} GET /resources for the catalog.", unknown(&uri)),
        ),
        Err(failure) => failure.into(),
    }
}

/// `decodeURIComponent`
fn percent_decoded(text: &str) -> Option<String> {
    let mut parts = text.split('%');
    let mut bytes = parts.next()?.as_bytes().to_vec();
    for part in parts {
        let (digits, rest) = part.split_at_checked(2)?;
        if !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        bytes.push(u8::from_str_radix(digits, 16).ok()?);
        bytes.extend(rest.as_bytes());
    }
    String::from_utf8(bytes).ok()
}

fn tool(
    server: &'static Server,
    name: &str,
    body: Result<Vec<u8>, usize>,
    stop: &Stop,
) -> Response {
    let Some(tool) = Tool::find(name) else {
        let reason = removed_message(name).unwrap_or_else(|| format!("unknown tool \"{name}\"."));
        return Response::error(
            404,
            format!("codemap serve: {reason} GET /tools for the catalog."),
        );
    };
    let args = match body {
        Ok(body) => read_arguments(&body),
        Err(limit) => Err(format!("codemap serve: request body exceeds {limit} bytes.")),
    };
    let args = args.and_then(|args| {
        check(name, tool.schema(), args, &|recipe| server.params_of(recipe)).map_err(|issues| {
            format!("codemap serve: invalid args for tool \"{name}\" — {}", issues.for_http())
        })
    });
    match args {
        Ok(args) => match server.answer(tool, args, stop.clone()) {
            Ok(answer) => send(answer),
            Err(failure) => failure.into(),
        },
        Err(reason) => Response::error(400, reason),
    }
}

fn read_arguments(body: &[u8]) -> Result<Value, String> {
    let body = String::from_utf8_lossy(body);
    if js::trim(&body).is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&body)
        .map_err(|error| format!("codemap serve: invalid JSON body: {error}"))
}

fn send(Answer { body, notes, freshness, has_news }: Answer) -> Response {
    let mut response = match body {
        Body::Text { text, content_type } => Response::new(200, content_type, text),
        Body::Whole(json) => Response::new(200, JSON, json),
        Body::Json(json) => {
            let merged = freshness.as_ref().filter(|_| has_news).and_then(|freshness| {
                with_member(&json, "index_freshness", &js::stringify(freshness))
            });
            Response::new(200, JSON, merged.unwrap_or(json))
        }
    };
    let headers = freshness.iter().flat_map(freshness_headers).chain(notes.headers());
    for (name, value) in headers {
        match response.headers.iter_mut().find(|(known, _)| *known == name) {
            Some((_, known)) => *known = format!("{known}; {value}"),
            None => response.headers.push((name, value)),
        }
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_when_to_ask_again() {
        let has_retry = |status| {
            let Response { headers, .. } = Failure::new(status, "").into();
            headers.contains(&("Retry-After", RETRY_AFTER.to_owned()))
        };
        assert!(has_retry(503));
        assert!(!has_retry(500));
    }

    #[test]
    fn decodes_as_a_browser_does() {
        assert_eq!(percent_decoded("codemap%3A%2F%2Fa b").as_deref(), Some("codemap://a b"));
        assert_eq!(percent_decoded("%C3%BC").as_deref(), Some("ü"));
        for broken in ["%", "%4", "%zz", "%+1", "%C3", "%ü"] {
            assert_eq!(percent_decoded(broken), None, "{broken}");
        }
    }

    #[test]
    fn an_empty_body_has_no_arguments() {
        assert_eq!(read_arguments(b" \n"), Ok(json!({})));
        assert!(
            read_arguments(b"{").unwrap_err().starts_with("codemap serve: invalid JSON body: ")
        );
    }
}
