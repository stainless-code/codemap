//! `codemap mcp` and `codemap serve`

use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;
use std::{env, fs, thread};

use codemap_commits::Base;
use codemap_index::{
    AutoIndexed, Line, Need, Opened, Problem, Running, open_current, open_part, update_for_server,
};
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, paths};
use codemap_serve::{
    HttpOptions, Order, Place, WatchOptions, check_host, run_http, run_mcp, run_watch,
    work_from_server,
};
use codemap_text::js;

use crate::args::{split_flag, whole_number};
use crate::output::{note, print};
use crate::{Location, Project};

const MCP_USAGE: &str = include_str!("mcp.txt");
const SERVE_USAGE: &str = include_str!("serve.txt");
const WATCH_USAGE: &str = include_str!("../help/watch.txt");

/// How long the files have to be quiet before the watcher looks.
const QUIET: Duration = Duration::from_millis(250);

pub(crate) fn mcp(project: &Project) -> Result<ExitCode, Refusal> {
    let Some(options) = Options::read(project, &[])? else {
        print(MCP_USAGE);
        return Ok(ExitCode::SUCCESS);
    };
    run_mcp(served(project, &options)?)?;
    Ok(ExitCode::SUCCESS)
}

pub(crate) fn serve(project: &Project) -> Result<ExitCode, Refusal> {
    let Some(options) = Options::read(project, &["--host", "--port", "--token"])? else {
        print(SERVE_USAGE);
        return Ok(ExitCode::SUCCESS);
    };
    let host = options.host.as_deref().unwrap_or("127.0.0.1");
    let host = check_host(host, options.token.as_deref()).map_err(Refusal)?;
    let served = served(project, &options)?;
    let port = options.port.unwrap_or(7878);
    run_http(served, HttpOptions { host, port, token: options.token })?;
    Ok(ExitCode::SUCCESS)
}

/// Makes the index for a server, and ends with it. Its messages go into the
/// log of the server, the last one into the answer to whoever waits. What it
/// did goes to stdout, and if the server wants that, then what it has looked at.
pub(crate) fn index(project: &Project) -> Result<ExitCode, Refusal> {
    let (config, Order { part, hands_over, .. }) = work_of_server(project)?;
    // `open_current` waits too, but not longer than a person would. This ends
    // when that run is gone, with the server, or after 4 hours: then nobody
    // believes the lock any more. A call doesn't wait that long for this one.
    while Running::find(&config.state_dir).is_some() {
        thread::sleep(Duration::from_millis(50));
    }
    let need = Need { reader: "The server", churn: part.is_none(), no_update: false };
    let mut report = |line| {
        if let Line::Note(line) = line {
            note(line);
        }
    };
    let failed = |problem: Problem| Refusal(problem.to_string());
    if hands_over && part.is_none() {
        let tell = |run: Option<AutoIndexed>| {
            print(run.map_or_else(String::new, |run| js::stringify(&run)));
        };
        let handed = update_for_server(&config, &need, tell, &mut report).map_err(failed)?;
        if let Some(handed) = handed.and_then(|handed| serde_json::to_string(&handed).ok()) {
            print(handed);
        }
        return Ok(ExitCode::SUCCESS);
    }
    let opened = match part {
        None => open_current(&config, &need, &mut report),
        part => open_part(&config, &need, &|| Ok(part.clone()), &mut report),
    };
    let Opened { freshness, .. } = opened.map_err(failed)?;
    if let Some(run) = freshness.and_then(|freshness| freshness.auto_indexed) {
        print(js::stringify(&run));
    }
    Ok(ExitCode::SUCCESS)
}

/// Makes the index of another commit for a server.
pub(crate) fn base_index(project: &Project) -> Result<ExitCode, Refusal> {
    let (config, _) = work_of_server(project)?;
    let commit = project.args.rest.get(1).map_or("", String::as_str);
    let base = Base { config: &config, commit, user: &config.user, with_all_files: false };
    base.open().map_err(|reason| Refusal(format!("codemap: {reason}")))?;
    Ok(ExitCode::SUCCESS)
}

/// By the settings that the server uses, which has said what is wrong with them.
fn work_of_server(project: &Project) -> Result<(Config, Order), Refusal> {
    let order = work_from_server()?;
    let Location { root, state_dir, .. } = project.find_location()?;
    // The server has made it. If it is gone, so is the project.
    if !state_dir.is_dir() {
        return Err(Refusal(format!("codemap: the folder {} is gone.", state_dir.display())));
    }
    let settings = order.settings.clone();
    let config = Config::resolve(&root, &state_dir, settings, &Overrides::default(), &mut |_| {})?;
    Ok((config, order))
}

/// `codemap watch`
pub(crate) fn watch(project: &Project) -> Result<ExitCode, Refusal> {
    let Some((quiet, is_silent)) = read_watch(&project.args.rest[1..])
        .map_err(|reason| Refusal(format!("codemap watch: {reason}")))?
    else {
        print(WATCH_USAGE);
        return Ok(ExitCode::SUCCESS);
    };
    let Location { root, state_dir, config_file } = project.location()?;
    if !may_watch(&root, "codemap watch") {
        return Ok(ExitCode::FAILURE);
    }
    run_watch(Place { root, state_dir, config_file }, WatchOptions { quiet, is_silent })?;
    Ok(ExitCode::SUCCESS)
}

/// Nothing if someone asks for help.
fn read_watch(rest: &[String]) -> Result<Option<(Duration, bool)>, String> {
    let (mut quiet, mut is_silent) = (QUIET, false);
    let mut left = rest.iter();
    while let Some(arg) = left.next() {
        let (flag, given) = split_flag(arg);
        match flag {
            "--help" | "-h" => return Ok(None),
            "--quiet" => is_silent = true,
            "--debounce" => {
                let value = given.or_else(|| left.next().map(String::as_str));
                let value = value.filter(|value| !value.is_empty() && !value.starts_with('-'));
                quiet = read_debounce(
                    value
                        .ok_or("\"--debounce\" requires a non-negative integer (milliseconds).")?,
                )?;
            }
            _ => {
                return Err(format!(
                    "unknown option \"{arg}\". Run `codemap watch --help` for usage."
                ));
            }
        }
    }
    Ok(Some((quiet, is_silent)))
}

#[derive(Debug, Default)]
struct Options {
    host: Option<String>,
    port: Option<u16>,
    token: Option<String>,
    no_watch: bool,
    debounce: Option<Duration>,
}

impl Options {
    /// Nothing if someone asks for help. `known` are the options that take a
    /// value, besides those of both servers.
    fn read(project: &Project, known: &[&str]) -> Result<Option<Self>, Refusal> {
        let (command, rest) = project.args.rest.split_first().expect("the name of the command");
        let refusal = |reason: &str| Refusal(format!("codemap {command}: {reason}"));
        let mut options = Self::default();
        let mut left = rest.iter();
        while let Some(arg) = left.next() {
            match &**arg {
                "--help" | "-h" => return Ok(None),
                "--no-watch" => {
                    options.no_watch = true;
                    continue;
                }
                "--watch" => {
                    note(format!(
                        "codemap {command}: \"--watch\" has no effect any more. The watcher is on by default, and CODEMAP_WATCH=0 or --no-watch turns it off. Delete the flag."
                    ));
                    continue;
                }
                _ => {}
            }
            let (name, given) = match arg.split_once('=') {
                Some((name, value)) => (name, Some(value.to_owned())),
                None => (&**arg, None),
            };
            if !known.contains(&name) && name != "--debounce" {
                return Err(refusal(&format!(
                    "unknown option \"{arg}\". Run `codemap {command} --help` for usage."
                )));
            }
            let value = given.or_else(|| left.next().cloned());
            let value = value.filter(|value| !value.is_empty() && !value.starts_with('-'));
            let value = value.ok_or_else(|| {
                let needs = match name {
                    "--host" => "an IP or hostname (default 127.0.0.1)",
                    "--port" => "a number (1-65535)",
                    "--token" => "a non-empty secret (use a long random string)",
                    _ => "a non-negative integer (milliseconds)",
                };
                refusal(&format!("\"{name}\" requires {needs}."))
            })?;
            match name {
                "--host" => options.host = Some(value),
                "--token" => options.token = Some(value),
                "--port" => {
                    let port = value.parse().ok().filter(|port| *port > 0);
                    options.port = Some(port.ok_or_else(|| {
                        refusal(&format!("\"--port {value}\" is not a valid port (1-65535)."))
                    })?);
                }
                _ => {
                    let quiet = read_debounce(&value).map_err(|reason| refusal(&reason))?;
                    options.debounce = Some(quiet);
                }
            }
        }
        Ok(Some(options))
    }
}

fn served(project: &Project, options: &Options) -> Result<codemap_serve::Project, Refusal> {
    let location = project.location()?;
    let label = format!("codemap {}", project.args.rest[0]);
    let watches = !options.no_watch && !is_watching_off() && may_watch(&location.root, &label);
    let Location { root, state_dir, config_file } = location;
    Ok(codemap_serve::Project {
        root: project.root.clone(),
        is_above_here: project.is_above_here,
        place: Place { root, state_dir, config_file },
        watch: watches.then(|| options.debounce.unwrap_or(QUIET)),
    })
}

fn read_debounce(value: &str) -> Result<Duration, String> {
    let millis = whole_number(value)
        .ok_or_else(|| format!("\"--debounce {value}\" is not a non-negative integer."))?;
    Ok(Duration::from_millis(millis.into()))
}

fn is_watching_off() -> bool {
    matches!(env::var("CODEMAP_WATCH").as_deref(), Ok("0" | "false"))
}

/// Whether this computer can follow the files, with a line in the log if not.
fn may_watch(root: &Path, label: &str) -> bool {
    let reason = if is_watching_off() {
        "CODEMAP_WATCH=0"
    } else if matches!(env::var("CODEMAP_WATCH").as_deref(), Ok("1" | "true"))
        || !(is_wsl() && is_windows_drive(&paths::with_slashes(&root.to_string_lossy())))
    {
        return true;
    } else {
        "WSL2 Windows drive mount (/mnt/*): file watcher unreliable on this path"
    };
    note(format!(
        "{label}: watcher disabled — {reason}.\n{label}: queries still check for changed files first, unless `autoIndex` is false. Set CODEMAP_WATCH=1 to turn it on anyway."
    ));
    false
}

fn is_wsl() -> bool {
    env::var_os("WSL_DISTRO_NAME").is_some()
        || fs::read_to_string("/proc/version").is_ok_and(|version| {
            let version = version.to_lowercase();
            version.contains("microsoft") || version.contains("wsl")
        })
}

/// `/mnt/c/project`
fn is_windows_drive(root: &str) -> bool {
    let Some(rest) = root.strip_prefix("/mnt/") else { return false };
    let (drive, _) = rest.split_once('/').unwrap_or((rest, ""));
    drive.len() == 1 && drive.starts_with(|c: char| c.is_ascii_alphabetic())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::args;

    fn read(line: &str, known: &[&str]) -> Result<Option<Options>, String> {
        let args = args::read(&line.split(' ').map(str::to_owned).collect::<Vec<_>>());
        let project = Project { args: &args, root: ".".into(), is_above_here: false };
        Options::read(&project, known).map_err(|refusal| refusal.0)
    }

    const SERVE: [&str; 3] = ["--host", "--port", "--token"];

    #[test]
    fn reads_the_options_of_a_server() {
        let options = read("serve --port=9000 --host [::1] --token a=b --no-watch", &SERVE);
        let Options { host, port, token, no_watch, .. } = options.unwrap().unwrap();
        assert_eq!((host.as_deref(), port), (Some("[::1]"), Some(9000)));
        assert_eq!((token.as_deref(), no_watch), (Some("a=b"), true));
        let debounce = read("mcp --debounce 500", &[]).unwrap().unwrap().debounce;
        assert_eq!(debounce, Some(Duration::from_millis(500)));
        assert!(read("mcp --debounce 500 -h", &[]).unwrap().is_none());
    }

    #[test]
    fn says_what_an_option_needs() {
        for (line, reason) in [
            ("serve --port", "\"--port\" requires a number (1-65535)."),
            ("serve --port=0", "\"--port 0\" is not a valid port (1-65535)."),
            ("serve --port 65536", "\"--port 65536\" is not a valid port (1-65535)."),
            ("serve --token --port 1", "\"--token\" requires a non-empty secret"),
            ("serve --host=", "\"--host\" requires an IP or hostname"),
            ("serve --debounce abc", "\"--debounce abc\" is not a non-negative integer."),
            ("serve --nope", "unknown option \"--nope\". Run `codemap serve --help` for usage."),
        ] {
            let said = read(line, &SERVE).unwrap_err();
            assert!(said.starts_with(&format!("codemap serve: {reason}")), "{line}: {said}");
        }
        assert!(read("mcp --port 3000", &[]).unwrap_err().contains("--port"));
    }

    #[test]
    fn knows_the_drives_of_windows() {
        for root in ["/mnt/c", "/mnt/c/project"] {
            assert!(is_windows_drive(root), "{root}");
        }
        for root in ["/mnt/data/project", "/home/me", "/mnt/"] {
            assert!(!is_windows_drive(root), "{root}");
        }
    }

    #[test]
    fn reads_the_options_of_watch() {
        let read = |line: &str| read_watch(&line.split(' ').map(str::to_owned).collect::<Vec<_>>());
        let millis = Duration::from_millis;
        assert_eq!(read("--quiet"), Ok(Some((QUIET, true))));
        assert_eq!(read("--debounce 500"), Ok(Some((millis(500), false))));
        assert_eq!(read("--debounce=0 --quiet"), Ok(Some((millis(0), true))));
        assert_eq!(read("--quiet -h"), Ok(None));
        let needs = "\"--debounce\" requires a non-negative integer (milliseconds).";
        for (line, problem) in [
            ("--debounce", needs),
            ("--debounce -5", needs),
            ("--debounce=", needs),
            ("--debounce abc", "\"--debounce abc\" is not a non-negative integer."),
            ("--bogus", "unknown option \"--bogus\". Run `codemap watch --help` for usage."),
        ] {
            assert_eq!(read(line), Err(problem.to_owned()), "{line}");
        }
    }
}
