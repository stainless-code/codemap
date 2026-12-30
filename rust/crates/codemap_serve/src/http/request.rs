use std::io::{self, ErrorKind, Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};

/// As Node does.
const LONGEST_HEAD: usize = 16 * 1024;
const MOST_HEADERS: usize = 100;
const LONGEST_CHUNK_LINE: usize = 1024;
/// All that this server reads, except `connection`, which is a list. If one
/// comes twice, two programs could go by different ones.
const ONCE: [&str; 7] = [
    "host",
    "content-length",
    "transfer-encoding",
    "expect",
    "origin",
    "sec-fetch-site",
    "authorization",
];

/// What a client sent before the body.
#[derive(Debug)]
pub(crate) struct Request {
    pub(crate) method: String,
    /// Without the part behind `?`
    pub(crate) path: String,
    is_http_1_0: bool,
    /// With names in lower case
    headers: Vec<(String, String)>,
}

/// Why the rest of a connection can't be read, with the status that says so.
#[derive(Debug)]
pub(crate) enum Broken {
    /// The client left, or was silent for too long.
    Left,
    Refused(u16, &'static str),
}

impl From<io::Error> for Broken {
    fn from(_: io::Error) -> Self {
        Self::Left
    }
}

/// How long a body is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Length {
    Known(usize),
    Chunked,
}

impl Request {
    #[cfg(test)]
    pub(crate) fn with_headers(headers: &[(&str, &str)]) -> Self {
        let owned = |(name, value): &(&str, &str)| ((*name).to_owned(), (*value).to_owned());
        let (method, path) = ("GET".to_owned(), "/".to_owned());
        Self { method, path, is_http_1_0: false, headers: headers.iter().map(owned).collect() }
    }

    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(known, _)| known == name).map(|(_, value)| &**value)
    }

    /// Whether the client may send another request on this connection.
    pub(crate) fn stays(&self) -> bool {
        let has = |word: &str| {
            let lists = self.headers.iter().filter(|(name, _)| name == "connection");
            let mut words = lists.flat_map(|(_, value)| value.split(','));
            words.any(|own| own.trim_ascii().eq_ignore_ascii_case(word))
        };
        if self.is_http_1_0 { has("keep-alive") } else { !has("close") }
    }

    fn parse(head: &[u8]) -> Result<Self, Broken> {
        let mut fields = [httparse::EMPTY_HEADER; MOST_HEADERS];
        let mut parsed = httparse::Request::new(&mut fields);
        match parsed.parse(head) {
            Ok(httparse::Status::Complete(_)) => {}
            Err(httparse::Error::TooManyHeaders) => {
                return Err(Broken::Refused(431, "too many headers"));
            }
            _ => return Err(Broken::Refused(400, "this isn't HTTP/1.1")),
        }
        let headers: Vec<(String, String)> = parsed
            .headers
            .iter()
            .map(|field| {
                let value = String::from_utf8_lossy(field.value).into_owned();
                (field.name.to_ascii_lowercase(), value)
            })
            .collect();
        let count = |name: &str| headers.iter().filter(|(known, _)| known == name).count();
        if ONCE.iter().any(|name| count(name) > 1) {
            return Err(Broken::Refused(400, "a header is there twice"));
        }
        let is_http_1_0 = parsed.version == Some(0);
        if !is_http_1_0 && count("host") == 0 {
            return Err(Broken::Refused(400, "the Host header is missing"));
        }
        let target = parsed.path.unwrap_or("/");
        Ok(Self {
            method: parsed.method.unwrap_or("GET").to_owned(),
            path: path_of(target).to_owned(),
            is_http_1_0,
            headers,
        })
    }

    fn length(&self) -> Result<Length, Broken> {
        match (self.header("transfer-encoding"), self.header("content-length")) {
            (None, None) => Ok(Length::Known(0)),
            (Some(coding), None) if coding.eq_ignore_ascii_case("chunked") => Ok(Length::Chunked),
            (None, Some(length)) if length.bytes().all(|byte| byte.is_ascii_digit()) => length
                .parse()
                .map(Length::Known)
                .map_err(|_| Broken::Refused(400, "the length of the body can't be read")),
            _ => Err(Broken::Refused(400, "the length of the body can't be read")),
        }
    }
}

/// `/a` of `/a?b` and of `http://host/a`
fn path_of(target: &str) -> &str {
    let target = target.split(['?', '#']).next().unwrap_or(target);
    let Some((_, rest)) = target.split_once("://").filter(|_| !target.starts_with('/')) else {
        return target;
    };
    rest.find('/').map_or("/", |start| &rest[start..])
}

/// Reads a connection, never longer than until a certain moment.
pub(crate) struct Input<'a> {
    stream: &'a TcpStream,
    /// What was read and not yet used
    buffer: Vec<u8>,
    until: Instant,
}

impl<'a> Input<'a> {
    pub(crate) fn new(stream: &'a TcpStream) -> Self {
        Self { stream, buffer: Vec::new(), until: Instant::now() }
    }

    pub(crate) fn wait_at_most(&mut self, time: Duration) {
        self.until = Instant::now() + time;
    }

    /// Gives `false` at the end.
    fn fill(&mut self) -> Result<bool, Broken> {
        let left = self.until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(Broken::Left);
        }
        self.stream.set_read_timeout(Some(left))?;
        let mut bytes = [0; 16 * 1024];
        let mut stream = self.stream;
        let length = loop {
            match stream.read(&mut bytes) {
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                read => break read?,
            }
        };
        self.buffer.extend_from_slice(&bytes[..length]);
        Ok(length > 0)
    }

    /// Nothing if the client has no more questions.
    pub(crate) fn head(
        &mut self,
        idle: Duration,
        whole: Duration,
    ) -> Result<Option<Request>, Broken> {
        self.wait_at_most(idle);
        if self.buffer.is_empty() && !self.fill()? {
            return Ok(None);
        }
        self.wait_at_most(whole);
        loop {
            // Some clients end a body with a line break too many.
            let breaks =
                self.buffer.iter().take_while(|byte| matches!(byte, b'\r' | b'\n')).count();
            self.buffer.drain(..breaks);
            if let Some(end) = find(&self.buffer, b"\r\n\r\n") {
                let head: Vec<u8> = self.buffer.drain(..end + 4).collect();
                return Request::parse(&head).map(Some);
            }
            if self.buffer.len() > LONGEST_HEAD {
                return Err(Broken::Refused(431, "the headers are too long"));
            }
            if !self.fill()? {
                return if self.buffer.is_empty() { Ok(None) } else { Err(Broken::Left) };
            }
        }
    }

    /// Exactly this much of the input.
    fn take(&mut self, length: usize) -> Result<Vec<u8>, Broken> {
        while self.buffer.len() < length {
            if !self.fill()? {
                return Err(Broken::Left);
            }
        }
        Ok(self.buffer.drain(..length).collect())
    }

    fn line(&mut self) -> Result<Vec<u8>, Broken> {
        loop {
            if let Some(end) = find(&self.buffer, b"\r\n") {
                let mut line = self.take(end + 2)?;
                line.truncate(end);
                return Ok(line);
            }
            if self.buffer.len() > LONGEST_CHUNK_LINE {
                return Err(Broken::Refused(400, "a chunk of the body has no length"));
            }
            if !self.fill()? {
                return Err(Broken::Left);
            }
        }
    }

    /// The body, or nothing if it has more than `limit` bytes. Then the rest of
    /// it is still in the connection.
    pub(crate) fn body(
        &mut self,
        request: &Request,
        limit: usize,
    ) -> Result<Option<Vec<u8>>, Broken> {
        let length = request.length()?;
        if matches!(length, Length::Known(length) if length > limit) {
            return Ok(None);
        }
        let waits =
            request.header("expect").is_some_and(|what| what.eq_ignore_ascii_case("100-continue"));
        if waits && self.buffer.is_empty() {
            let mut stream = self.stream;
            stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        }
        match length {
            Length::Known(length) => self.take(length).map(Some),
            Length::Chunked => self.chunks(limit),
        }
    }

    fn chunks(&mut self, limit: usize) -> Result<Option<Vec<u8>>, Broken> {
        let mut body = Vec::new();
        loop {
            let line = self.line()?;
            let digits = line.split(|byte| *byte == b';').next().unwrap_or_default().trim_ascii();
            let length = std::str::from_utf8(digits)
                .ok()
                .filter(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()))
                .and_then(|digits| usize::from_str_radix(digits, 16).ok())
                .ok_or(Broken::Refused(400, "a chunk of the body has no length"))?;
            if length == 0 {
                // Headers may follow, which nobody needs.
                while !self.line()?.is_empty() {}
                return Ok(Some(body));
            }
            if length > limit - body.len() {
                return Ok(None);
            }
            body.extend(self.take(length)?);
            if !self.line()?.is_empty() {
                return Err(Broken::Refused(400, "a chunk of the body is longer than it says"));
            }
        }
    }

    /// Reads what the client still sends, so that it gets the answer. Without
    /// this, the system may throw the answer away.
    pub(crate) fn drain(&mut self, most: usize) {
        let mut read = 0;
        while read < most && self.fill().unwrap_or(false) {
            read += self.buffer.len();
            self.buffer.clear();
        }
    }
}

fn find(bytes: &[u8], what: &[u8]) -> Option<usize> {
    bytes.windows(what.len()).position(|window| window == what)
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::thread;

    use super::*;

    /// What a server reads if a client sends this and leaves.
    fn receive<T: Send>(sent: &[u8], read: impl FnOnce(&mut Input) -> T + Send) -> T {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        thread::scope(|scope| {
            scope.spawn(move || {
                let mut stream = TcpStream::connect(address).unwrap();
                // A server that refuses early closes the connection.
                drop(stream.write_all(sent));
            });
            let (stream, _) = listener.accept().unwrap();
            read(&mut Input::new(&stream))
        })
    }

    const TIME: Duration = Duration::from_secs(5);

    fn body(sent: &str, limit: usize) -> Result<Option<String>, String> {
        receive(sent.as_bytes(), |input| {
            let request = input.head(TIME, TIME).map_err(|broken| format!("{broken:?}"))?.unwrap();
            let body = input.body(&request, limit).map_err(|broken| format!("{broken:?}"))?;
            Ok(body.map(|body| String::from_utf8(body).unwrap()))
        })
    }

    #[test]
    fn reads_one_request_after_the_other() {
        let sent = "POST /tool/a?b=c HTTP/1.1\r\nHost: h\r\nContent-Length: 2\r\n\r\n{}\r\n\
                    GET http://h/health HTTP/1.0\r\nConnection: Keep-Alive\r\n\r\n";
        receive(sent.as_bytes(), |input| {
            let first = input.head(TIME, TIME).unwrap().unwrap();
            assert_eq!((&*first.method, &*first.path), ("POST", "/tool/a"));
            assert!(first.stays());
            assert_eq!(input.body(&first, 2).unwrap().unwrap(), b"{}");
            let second = input.head(TIME, TIME).unwrap().unwrap();
            assert_eq!((&*second.path, second.header("host")), ("/health", None));
            assert!(second.stays());
            assert!(input.head(TIME, TIME).unwrap().is_none());
        });
    }

    #[test]
    fn reads_a_body_in_chunks() {
        let chunked = |chunks: &str, limit| {
            let head = "POST / HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n";
            body(&format!("{head}{chunks}"), limit)
        };
        assert_eq!(
            chunked("3\r\nabc\r\nA;x=y\r\n0123456789\r\n0\r\nT: 1\r\n\r\n", 13),
            Ok(Some("abc0123456789".to_owned()))
        );
        assert_eq!(chunked("3\r\nabc\r\nA\r\n0123456789\r\n0\r\n\r\n", 12), Ok(None));
        for broken in ["x\r\n", "-1\r\n", "+3\r\nabc\r\n", "2\r\nabc\r\n0\r\n\r\n", "\r\n"] {
            assert!(chunked(broken, 100).unwrap_err().contains("400"), "{broken}");
        }
        assert_eq!(chunked("ffffffffffffffff\r\n", 100), Ok(None));
        assert_eq!(chunked("3\r\nab", 100), Err("Left".to_owned()));
    }

    #[test]
    fn a_body_over_the_limit_is_not_read() {
        let sent = "POST / HTTP/1.1\r\nHost: h\r\nContent-Length: 3\r\n\r\nabc";
        assert_eq!(body(sent, 2), Ok(None));
        assert_eq!(body(sent, 3), Ok(Some("abc".to_owned())));
    }

    #[test]
    fn refuses_what_two_programs_could_read_in_two_ways() {
        for headers in [
            "Content-Length: 1\r\nContent-Length: 2",
            "Content-Length: 1\r\nTransfer-Encoding: chunked",
            "Transfer-Encoding: gzip, chunked",
            "Content-Length: +1",
            "Content-Length: 1, 1",
            "Host: other",
            // An empty one counts as none, and must not hide the second one.
            "Origin:\r\nOrigin: http://example.com",
            "Sec-Fetch-Site: none\r\nSec-Fetch-Site: cross-site",
            "Authorization: Bearer a\r\nauthorization: Bearer b",
            "Expect: 100-continue\r\nExpect: 100-continue",
        ] {
            let sent = format!("POST / HTTP/1.1\r\nHost: h\r\n{headers}\r\n\r\na");
            assert!(body(&sent, 100).unwrap_err().contains("400"), "{headers}");
        }
        assert!(body("GET / HTTP/1.1\r\n\r\n", 0).unwrap_err().contains("Host header"));
        assert!(body("nonsense\r\n\r\n", 0).unwrap_err().contains("400"));
        let long = format!("GET / HTTP/1.1\r\nHost: {}", "x".repeat(20_000));
        assert!(body(&long, 0).unwrap_err().contains("431"));
    }

    #[test]
    fn every_connection_header_counts() {
        let sent = b"GET / HTTP/1.1\r\nHost: h\r\nConnection: a\r\nConnection: b, close\r\n\r\n";
        receive(sent, |input| assert!(!input.head(TIME, TIME).unwrap().unwrap().stays()));
    }

    #[test]
    fn a_silent_client_does_not_keep_a_thread() {
        let short = Duration::from_millis(20);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, _) = listener.accept().unwrap();
        let mut input = Input::new(&stream);
        assert!(matches!(input.head(short, short), Err(Broken::Left)));
        client.write_all(b"GET / HT").unwrap();
        assert!(matches!(input.head(TIME, short), Err(Broken::Left)));
    }
}
