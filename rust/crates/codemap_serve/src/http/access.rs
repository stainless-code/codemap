//! Who may ask: programs on this machine, not a page in a browser, and with a
//! token whoever has it.

use std::net::Ipv4Addr;

use codemap_text::js;

use super::HttpOptions;
use super::request::Request;

#[derive(Debug)]
pub(crate) struct Access {
    pub(crate) port: u16,
    /// Only for a server that listens on this machine alone
    hosts: Option<Vec<String>>,
    token: Option<String>,
}

/// The host without the brackets around an IPv6 address. Refuses one that
/// others can reach, unless there is a token.
pub fn check_host(host: &str, token: Option<&str>) -> Result<String, String> {
    let host = host.strip_prefix('[').and_then(|host| host.strip_suffix(']')).unwrap_or(host);
    let has_token = token.is_some_and(|token| !js::trim(token).is_empty());
    if is_local(host) || has_token {
        return Ok(host.to_owned());
    }
    Err("codemap serve: non-loopback bind requires --token (use a long random secret). Example: codemap serve --host 0.0.0.0 --token $(openssl rand -hex 32)".to_owned())
}

fn is_local(host: &str) -> bool {
    let is_local_v4 = |host: &str| host.parse().is_ok_and(|ip: Ipv4Addr| ip.is_loopback());
    host.eq_ignore_ascii_case("localhost") || host == "::1" || is_local_v4(host)
}

impl Access {
    pub(super) fn new(HttpOptions { host, port, token }: HttpOptions) -> Self {
        let names = ["127.0.0.1", "localhost", "[::1]", &*host];
        let with_port = names.map(|name| format!("{name}:{port}"));
        // Clients leave out the usual port.
        let without = names.iter().filter(|_| port == 80).map(|name| (*name).to_owned());
        let hosts = is_local(&host).then(|| with_port.into_iter().chain(without).collect());
        Self { port, hosts, token }
    }

    /// Why a browser may have sent this for a page of somebody else.
    pub(crate) fn refuse(&self, request: &Request) -> Option<String> {
        const NO_BROWSERS: &str =
            "codemap serve does not accept browser-driven cross-origin requests.";
        let site = request.header("sec-fetch-site");
        if let Some(site @ ("cross-site" | "same-site")) = site {
            return Some(format!(
                "cross-origin request rejected (Sec-Fetch-Site: {site}). {NO_BROWSERS}"
            ));
        }
        if let (Some(hosts), Some(host)) = (&self.hosts, request.header("host"))
            && !hosts.iter().any(|known| known == host)
        {
            let port = self.port;
            return Some(format!(
                "unexpected Host header \"{host}\" (possible DNS rebinding) — loopback bind only accepts 127.0.0.1:{port} / localhost:{port} / [::1]:{port}."
            ));
        }
        let origin = request.header("origin").filter(|origin| !origin.is_empty())?;
        Some(format!("cross-origin request rejected (Origin: {origin}). {NO_BROWSERS}"))
    }

    /// Whether nobody needs a token.
    pub(super) const fn is_open(&self) -> bool {
        self.token.is_none()
    }

    pub(crate) fn has_token(&self, request: &Request) -> bool {
        let Some(token) = &self.token else { return true };
        let given = request.header("authorization").and_then(|given| given.strip_prefix("Bearer "));
        given.is_some_and(|given| is_same(given.as_bytes(), token.as_bytes()))
    }
}

/// Takes the same time for every wrong token of one length, so that nobody can
/// find it letter by letter.
fn is_same(given: &[u8], token: &[u8]) -> bool {
    let difference = given.iter().zip(token).fold(0, |all, (a, b)| all | (a ^ b));
    given.len() == token.len() && std::hint::black_box(difference) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn access(host: &str, port: u16, token: Option<&str>) -> Access {
        let token = token.map(str::to_owned);
        Access::new(HttpOptions { host: host.to_owned(), port, token })
    }

    fn refuse(access: &Access, headers: &[(&str, &str)]) -> Option<String> {
        access.refuse(&Request::with_headers(headers))
    }

    #[test]
    fn a_host_that_others_reach_needs_a_token() {
        for host in ["127.0.0.1", "127.0.0.2", "localhost", "LOCALHOST", "::1", "[::1]"] {
            assert!(check_host(host, None).is_ok(), "{host}");
        }
        for host in ["0.0.0.0", "::", "192.168.1.5", "example.com", "127.0.0", "127.0.0.1.nip.io"] {
            assert!(check_host(host, None).is_err(), "{host}");
            assert!(check_host(host, Some(" ")).is_err(), "{host}");
            assert!(check_host(host, Some("secret")).is_ok(), "{host}");
        }
        assert_eq!(check_host("[::1]", None).as_deref(), Ok("::1"));
    }

    #[test]
    fn refuses_what_a_page_in_a_browser_sends() {
        let access = access("127.0.0.1", 7878, None);
        let host = ("host", "127.0.0.1:7878");
        assert_eq!(refuse(&access, &[host]), None);
        assert_eq!(refuse(&access, &[("host", "localhost:7878"), ("origin", "")]), None);
        assert_eq!(refuse(&access, &[host, ("sec-fetch-site", "none")]), None);
        for header in [
            ("origin", "null"),
            ("origin", "http://127.0.0.1:7878"),
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-site", "same-site"),
        ] {
            assert!(refuse(&access, &[host, header]).is_some(), "{header:?}");
        }
        for name in ["evil.example:7878", "127.0.0.1", "127.0.0.1:80", ""] {
            assert!(refuse(&access, &[("host", name)]).is_some(), "{name}");
        }
    }

    #[test]
    fn the_usual_port_is_left_out() {
        assert_eq!(refuse(&access("127.0.0.1", 80, None), &[("host", "127.0.0.1")]), None);
    }

    #[test]
    fn only_the_whole_token_counts() {
        let access = access("0.0.0.0", 7878, Some("secret"));
        let has =
            |value: &str| access.has_token(&Request::with_headers(&[("authorization", value)]));
        assert!(has("Bearer secret"));
        for value in ["secret", "bearer secret", "Bearer secre", "Bearer secrets", "Bearer "] {
            assert!(!has(value), "{value}");
        }
        assert!(!access.has_token(&Request::with_headers(&[])));
    }
}
