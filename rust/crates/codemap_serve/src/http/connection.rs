use std::io::{ErrorKind, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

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

/// For the answer to a client that sends nothing more. It may still read, like
/// `nc` in a script, or be gone: the system doesn't say which.
const PATIENCE: Duration = Duration::from_millis(500);

/// How much of a refused body is read, and how long.
const DRAIN: (usize, Duration) = (64 * 1024 * 1024, Duration::from_secs(5));

/// Answers the requests of one client.
pub(super) fn serve(stream: &TcpStream, is_full: bool, server: &'static Server, access: &Access) {
    // Answers are written in one piece.
    drop(stream.set_nodelay(true));
    drop(stream.set_write_timeout(Some(WRITE)));
    let mut input = Input::new(stream);
    let refuse = |status, reason| {
        let message = format!("codemap serve: {reason}.");
        Response::error(status, message).with_version(access.is_open())
    };
    if is_full {
        let busy = refuse(503, "too many connections");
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
                drop(send(stream, refuse(status, reason), true, false));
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
            Err(Broken::Refused(status, reason)) => (refuse(status, reason), false),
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
        let mut silent_since = None;
        while waits.recv_timeout(LOOK) == Err(RecvTimeoutError::Timeout) {
            let has_left = match look(stream) {
                Client::Stays => false,
                Client::IsSilent => {
                    silent_since.get_or_insert_with(Instant::now).elapsed() >= PATIENCE
                }
                Client::Left => true,
            };
            if has_left {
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

enum Client {
    Stays,
    /// It has closed the side on which it sends.
    IsSilent,
    Left,
}

fn look(stream: &TcpStream) -> Client {
    if stream.set_nonblocking(true).is_err() {
        return Client::Left;
    }
    let looked = stream.peek(&mut [0]);
    if stream.set_nonblocking(false).is_err() {
        return Client::Left;
    }
    match looked {
        Ok(0) => Client::IsSilent,
        Ok(_) => Client::Stays,
        Err(error) if error.kind() == ErrorKind::WouldBlock => Client::Stays,
        Err(_) => Client::Left,
    }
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

#[cfg(test)]
mod tests {
    use std::net::TcpListener;

    use super::*;

    /// A client that sends nothing more, and what became of its call.
    fn ask_and_close_one_side(answer: impl FnOnce(&Stop) + Send) -> bool {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        let (stream, _) = listener.accept().unwrap();
        let stop = Stop::default();
        let mut was_stopped = false;
        while_connected(&stream, &stop, || {
            answer(&stop);
            was_stopped = stop.is_set();
            Response::error(500, "")
        });
        was_stopped
    }

    #[test]
    fn a_client_that_has_said_all_still_gets_a_quick_answer() {
        assert!(!ask_and_close_one_side(|_| thread::sleep(LOOK * 2)));
        assert!(ask_and_close_one_side(|stop| {
            while !stop.is_set() {
                thread::sleep(Duration::from_millis(1));
            }
        }));
    }
}
