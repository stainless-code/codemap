//! With a program of the system, which knows its proxies and certificates. A
//! TLS of our own would add megabytes to every codemap, for something that few
//! projects use, once for each version.

use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use codemap_project::program;
use codemap_text::js;

const CHECKSUMS: &str = "checksums.txt";
const LONGEST_MS: u64 = 300_000;

/// The first of these files that the release has, once its checksum is right.
pub(crate) fn verified_archive(
    release: &str,
    files: &[String],
    folder: &Path,
) -> Result<PathBuf, String> {
    let list = folder.join(CHECKSUMS);
    get(&format!("{release}/{CHECKSUMS}"), &list)?;
    let list = fs::read_to_string(list).map_err(|error| format!("{CHECKSUMS}: {error}"))?;
    let (file, expected) = first_of(files, &list)
        .ok_or_else(|| format!("{CHECKSUMS} has no entry for {}", files.join(" or ")))?;
    let archive = folder.join(file);
    get(&format!("{release}/{file}"), &archive)?;
    let bytes = fs::read(&archive).map_err(|error| format!("{file}: {error}"))?;
    let actual = codemap_text::hash_of_bytes(&bytes);
    if actual != expected {
        return Err(format!("checksum mismatch for {file} (expected {expected}, got {actual})"));
    }
    Ok(archive)
}

fn first_of<'a>(files: &'a [String], list: &str) -> Option<(&'a str, String)> {
    files.iter().find_map(|file| Some((&**file, checksum_of(file, list)?)))
}

fn checksum_of(file: &str, list: &str) -> Option<String> {
    list.split('\n').find_map(|line| {
        let mut parts = line.split_ascii_whitespace();
        let (sum, name) = (parts.next()?, parts.next()?);
        let is_sum = sum.len() == 64 && sum.bytes().all(|byte| byte.is_ascii_hexdigit());
        let is_file = name.strip_prefix('*').unwrap_or(name) == file;
        (is_sum && is_file).then(|| sum.to_ascii_lowercase())
    })
}

fn get(url: &str, to: &Path) -> Result<(), String> {
    let longest = env::var("CODEMAP_DOWNLOAD_TIMEOUT_MS").ok();
    let longest = longest.and_then(|given| js::trim(&given).parse().ok());
    let longest = longest.filter(|millis| *millis > 0).unwrap_or(LONGEST_MS);
    match with_curl(url, to, longest) {
        Err(Failed::NoProgram) => match with_wget(url, to, longest) {
            Err(Failed::NoProgram) => {
                Err("neither curl nor wget is there to download it".to_owned())
            }
            done => done.map_err(|failed| failed.explain(url, longest)),
        },
        done => done.map_err(|failed| failed.explain(url, longest)),
    }
}

enum Failed {
    NoProgram,
    TimedOut,
    Status(String),
    Network(String),
    /// By wget, which may be unable to go through the proxy.
    NoTunnel(String),
}

impl Failed {
    fn explain(self, url: &str, longest: u64) -> String {
        match self {
            Self::NoProgram => format!("download failed for {url}"),
            Self::TimedOut => format!(
                "download timed out after {longest}ms: {url} (set CODEMAP_DOWNLOAD_TIMEOUT_MS to change the limit); {}",
                about_proxy(url)
            ),
            Self::Status(status) => format!("download failed for {url} (HTTP {status})"),
            Self::Network(reason) => {
                format!("download failed for {url} ({reason}); {}", about_proxy(url))
            }
            Self::NoTunnel(reason) => format!(
                "download failed for {url} ({reason}); the wget of Alpine can't use HTTPS_PROXY, so install curl"
            ),
        }
    }
}

/// Its address can hold a password, so nobody sees it.
fn about_proxy(url: &str) -> String {
    let name = if url.starts_with("https:") { "HTTPS_PROXY" } else { "HTTP_PROXY" };
    if given(name).is_some() {
        format!("{name} is set, so it went through that proxy, unless NO_PROXY names the host")
    } else {
        format!("behind a proxy, set {name}")
    }
}

/// In lower case or in capitals.
fn given(name: &str) -> Option<OsString> {
    let of = |name: &str| env::var_os(name).filter(|value| !value.is_empty());
    of(&name.to_ascii_lowercase()).or_else(|| of(name))
}

fn run(command: &mut Command) -> Result<Output, Failed> {
    // wget reads only the names in lower case, and curl reads only `http_proxy`.
    for name in ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"] {
        if let Some(value) = given(name) {
            command.env(name.to_ascii_lowercase(), value);
        }
    }
    command.stdin(Stdio::null()).output().map_err(|error| match error.kind() {
        ErrorKind::NotFound => Failed::NoProgram,
        _ => Failed::Network(error.to_string()),
    })
}

fn with_curl(url: &str, to: &Path, longest: u64) -> Result<(), Failed> {
    const TIMED_OUT: i32 = 28;
    let mut curl = program::command(crate::archive::of_system("curl"));
    // Without the settings of the user, which could change where it writes to.
    curl.args(["-q", "-sS", "--location", "--fail", "--write-out", "%{http_code}"]);
    if url.starts_with("https:") {
        curl.args(["--proto", "=https"]);
    }
    let seconds = format!("{}.{:03}", longest / 1000, longest % 1000);
    curl.args(["--max-time", &seconds, "--output"]).arg(to).args(["--", url]);
    let done = run(&mut curl)?;
    if done.status.success() {
        return Ok(());
    }
    let status = String::from_utf8_lossy(&done.stdout).into_owned();
    Err(match done.status.code() {
        Some(TIMED_OUT) => Failed::TimedOut,
        _ if status.starts_with(['4', '5']) => Failed::Status(status),
        _ => Failed::Network(first_line(&done, "curl: ")),
    })
}

/// Alpine has only this one.
fn with_wget(url: &str, to: &Path, longest: u64) -> Result<(), Failed> {
    let seconds = longest.div_ceil(1000).to_string();
    let done = run(program::command("wget").args(["-T", &seconds, "-O"]).arg(to).arg(url))?;
    if done.status.success() {
        return Ok(());
    }
    let reason = first_line(&done, "wget: ");
    let needs_tunnel = url.starts_with("https:") && given("HTTPS_PROXY").is_some();
    Err(if needs_tunnel { Failed::NoTunnel(reason) } else { Failed::Network(reason) })
}

fn first_line(done: &Output, start: &str) -> String {
    let said = String::from_utf8_lossy(&done.stderr);
    let mut lines = said.split('\n').map(str::trim_ascii).filter(|line| !line.is_empty());
    // wget says first what it is going to do.
    let line = lines.clone().find(|line| line.starts_with(start)).or_else(|| lines.next());
    line.map_or_else(
        || done.status.to_string(),
        |line| line.strip_prefix(start).unwrap_or(line).to_owned(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_checksum() {
        let sum = "AB".repeat(32);
        let list = format!("{}  other\n{sum} *a.zip\r\nshort  b.zip\n", "0".repeat(64));
        assert_eq!(checksum_of("a.zip", &list), Some("ab".repeat(32)));
        assert_eq!(checksum_of("b.zip", &list), None);
        assert_eq!(checksum_of("zip", &list), None);
    }

    #[test]
    fn takes_the_first_file_that_the_release_has() {
        let files = ["arm64.zip", "amd64.zip"].map(str::to_owned);
        let line = |file: &str| format!("{}  {file}\n", "0".repeat(64));
        let name = |list: &str| first_of(&files, list).map(|(file, _)| file);
        assert_eq!(name(&(line("amd64.zip") + &line("arm64.zip"))), Some("arm64.zip"));
        assert_eq!(name(&line("amd64.zip")), Some("amd64.zip"));
        assert_eq!(name(&line("other")), None);
    }
}
