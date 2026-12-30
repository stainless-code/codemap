use std::io::{ErrorKind, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use super::access::Access;
use super::request::{Broken, Input};
use super::routes::{self, Response};
use crate::server::Server;
use crate::stop::Stop;

// As in Node.
const IDLE: Duration = Duration::from_secs(5);
const HEAD: Duration = Duration::from_secs(60);
const BODY: Duration = Duration::from_secs(300);
/// Between two pieces of an answer
const WRITE: Duration = Duration::from_secs(60);

/// How often a long call looks whether its client is still there.
const LOOK: Duration = Duration::from_millis(100);

/// How much of a refused body is read, and how long.
const DRAIN: (usize, Duration) = (64 * 1024 * 1024, Duration::from_secs(5));

/// Answers the requests of one client.
pub(super) fn serve(stream: &TcpStream, is_full: bool, server: &'static Server, access: &Access) {
    // Answers are written in one piece.
    drop(stream.set_nodelay(true));
    drop(stream.set_write_timeout(Some(WRITE)));
    let mut input = Input::new(stream);
    if is_full {
        let busy = Response::error(503, "codemap serve: too many connections.");
        drop(send(stream, busy, true, false));
        return close(stream, &mut input);
    }
    // Before its first request, a client may take its time.
    let mut idle = HEAD;
    loop {
        let request = match input.head(idle, HEAD) {
            Ok(Some(request)) => request,
            Ok(None) | Err(Broken::Left) => return,
            Err(Broken::Refused(status, reason)) => {
                let refusal = Response::error(status, format!("codemap serve: {reason}."));
                drop(send(stream, refusal, true, false));
                return close(stream, &mut input);
            }
        };
        idle = IDLE;
        let stop = Stop::default();
        let running = server.life.begin(&stop);
        input.wait_at_most(BODY);
        let limit = routes::body_limit(&request);
        let (response, is_read) = match input.body(&request, limit) {
            Ok(body) => {
                let is_read = body.is_some();
                let body = body.ok_or(limit);
                let answer = || routes::answer(server, access, &request, body, &stop);
                (while_connected(stream, &stop, answer), is_read)
            }
            Err(Broken::Left) => return,
            Err(Broken::Refused(status, reason)) => {
                (Response::error(status, format!("codemap serve: {reason}.")), false)
            }
        };
        let closes = !is_read || !request.stays() || server.life.is_ending();
        let sent = send(stream, response, closes, request.method == "HEAD");
        // A client that stays connected must not hold up the end of the server.
        drop(running);
        if sent.is_err() {
            return;
        }
        if closes {
            return close(stream, &mut input);
        }
    }
}

/// Stops the work when the client leaves.
fn while_connected(
    stream: &TcpStream,
    stop: &Stop,
    answer: impl FnOnce() -> Response + Send,
) -> Response {
    let (done, waits) = mpsc::channel::<()>();
    let result = thread::scope(|scope| {
        let work = scope.spawn(move || {
            // Dropped at the end, also after a panic.
            let _done = done;
            answer()
        });
        while waits.recv_timeout(LOOK) == Err(RecvTimeoutError::Timeout) {
            if has_left(stream) {
                stop.set();
                break;
            }
        }
        work.join()
    });
    result.unwrap_or_else(|_| {
        Response::error(500, "codemap serve: this call failed. The log says more.")
    })
}

fn has_left(stream: &TcpStream) -> bool {
    if stream.set_nonblocking(true).is_err() {
        return true;
    }
    let looked = stream.peek(&mut [0]);
    let is_silent = matches!(&looked, Err(error) if error.kind() == ErrorKind::WouldBlock);
    stream.set_nonblocking(false).is_err() || !(is_silent || matches!(looked, Ok(1..)))
}

fn send(
    mut stream: &TcpStream,
    Response { status, headers, body }: Response,
    closes: bool,
    is_head: bool,
) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {status} {}\r\n", reason(status));
    for (name, value) in &headers {
        // The values are ours, but a line break in one would add a header.
        let value: String = value.chars().filter(|c| !c.is_control()).collect();
        head.extend([name, ": ", &value, "\r\n"]);
    }
    head.extend(["Content-Length: ", &body.len().to_string(), "\r\n"]);
    head.push_str(if closes {
        "Connection: close\r\n"
    } else {
        "Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n"
    });
    head.push_str("\r\n");
    let mut bytes = head.into_bytes();
    if !is_head {
        bytes.extend(body);
    }
    stream.write_all(&bytes)?;
    stream.flush()
}

fn close(stream: &TcpStream, input: &mut Input) {
    drop(stream.shutdown(Shutdown::Write));
    let (most, time) = DRAIN;
    input.wait_at_most(time);
    input.drain(most);
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        431 => "Request Header Fields Too Large",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    }
}
