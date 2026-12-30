//! The tools over HTTP, for scripts: `POST /tool/<name>` with the arguments as
//! JSON gives the answer as it is.

mod access;
mod connection;
mod request;
mod routes;

use std::io::{self, ErrorKind};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use access::Access;
pub use access::check_host;
use codemap_project::Refusal;
pub use routes::Health;

use crate::log;
use crate::server::{Project, Server};

/// Each connection has a thread. A script that never closes its connections
/// must not take all of them.
const MOST_CONNECTIONS: usize = 256;

#[derive(Debug)]
pub struct HttpOptions {
    /// Without brackets
    pub host: String,
    pub port: u16,
    pub token: Option<String>,
}

/// Answers until the program is stopped.
pub fn run(project: Project, options: HttpOptions) -> Result<(), Refusal> {
    let HttpOptions { host, port, .. } = &options;
    let listener = TcpListener::bind((&**host, *port)).map_err(|error| {
        Refusal(match error.kind() {
            ErrorKind::AddrInUse => format!(
                "codemap serve: port {port} on {host} is in use. Choose another one with --port <n>."
            ),
            ErrorKind::PermissionDenied => format!(
                "codemap serve: this user may not open port {port}. Choose one above 1023 with --port <n>."
            ),
            _ => format!("codemap serve: can't listen on {host}:{port}: {error}"),
        })
    })?;
    let watches = project.watch.is_some();
    let server = Server::start(project, "codemap serve", " received")?;
    let address = if host.contains(':') { format!("[{host}]") } else { host.clone() };
    log(format!(
        "codemap serve: listening on http://{address}:{port}{}{}",
        if options.token.is_some() { " (auth: Bearer)" } else { "" },
        if watches { " (watch: on)" } else { "" }
    ));
    let access: &'static Access = Box::leak(Box::new(Access::new(options)));
    listen(&listener, server, access)
}

fn listen(
    listener: &TcpListener,
    server: &'static Server,
    access: &'static Access,
) -> Result<(), Refusal> {
    static CONNECTIONS: AtomicUsize = AtomicUsize::new(0);
    loop {
        let stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if is_passing(&error) => continue,
            Err(error) => return Err(Refusal(format!("codemap serve: {error}"))),
        };
        if server.life.is_ending() {
            continue;
        }
        let is_full = CONNECTIONS.fetch_add(1, Ordering::AcqRel) >= MOST_CONNECTIONS;
        let serve = move || {
            connection::serve(&stream, is_full, server, access);
            CONNECTIONS.fetch_sub(1, Ordering::AcqRel);
        };
        if let Err(error) = thread::Builder::new().spawn(serve) {
            CONNECTIONS.fetch_sub(1, Ordering::AcqRel);
            log(format!("codemap serve: no thread for a connection: {error}"));
        }
    }
}

/// It is about one client, not about the server. Without free files, the next
/// connection may work again.
fn is_passing(error: &io::Error) -> bool {
    const TOO_MANY_FILES: [i32; 2] = [23, 24];
    if error.raw_os_error().is_some_and(|code| TOO_MANY_FILES.contains(&code)) {
        thread::sleep(std::time::Duration::from_millis(100));
        return true;
    }
    matches!(
        error.kind(),
        ErrorKind::ConnectionAborted | ErrorKind::ConnectionReset | ErrorKind::Interrupted
    )
}
