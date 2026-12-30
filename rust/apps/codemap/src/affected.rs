//! `codemap affected`: the test files that a change concerns.

use std::io::Read;
use std::process::ExitCode;

use codemap_commits::{Place, changed_since};
use codemap_db::rusqlite::{self, Connection};
use codemap_impact::{
    Affected, AffectedCoverage, AffectedPart, AffectedProject, AffectedQuestion, DEFAULT_MAX_DEPTH,
    TestFilter, affected, changed_paths, nothing_affected,
};
use codemap_index::{IndexCoverage, Need};
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, TypedPaths};
use codemap_text::js;

use crate::Project;
use crate::args::whole_number;
use crate::open::{OpenPart, open_for};
use crate::output::{fail, json, note, print};

const USAGE: &str = include_str!("help/affected.txt");

#[derive(Debug, Default)]
struct Request {
    changed: Changed,
    test_glob: Option<String>,
    test_glob_only: bool,
    max_depth: Option<u32>,
    output: Output,
    no_auto_index: bool,
}

/// Where the changed files come from.
#[derive(Debug, Default)]
enum Changed {
    Paths(Vec<String>),
    Stdin,
    Since(String),
    /// Since the last commit.
    #[default]
    Open,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Output {
    #[default]
    Text,
    /// `--json`
    Rows,
    /// `--json --with-summary`
    Everything,
}

pub(crate) fn run(project: &Project) -> ExitCode {
    let request = match read_request(&project.args.rest[1..]) {
        Ok(Some(request)) => request,
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Err(refusal) => {
            note(refusal);
            return ExitCode::FAILURE;
        }
    };
    match answer(project, &request) {
        Ok(found) => show(&found, &request),
        Err(refusal) => return fail(refusal, request.output != Output::Text),
    }
    ExitCode::SUCCESS
}

fn show(found: &Affected, request: &Request) {
    // The list alone doesn't say what it is.
    if request.output != Output::Everything {
        note(&found.answer);
    }
    found.warning.iter().chain(&found.general_warning).for_each(note);
    match request.output {
        Output::Everything => return print(json(found)),
        Output::Rows => {
            if !found.actions.is_empty() {
                note(format!("@codemap/actions {}", json(&found.actions)));
            }
            return print(json(&found.matches));
        }
        Output::Text => {}
    }
    for test in &found.matches {
        let fallback = test.package_fallback.as_ref();
        let fallback =
            fallback.map_or_else(String::new, |import| format!("\twhole package: {import}"));
        print(format!("{}\t(depth {}){fallback}", test.test_path, test.impact_depth));
    }
}

fn answer(project: &Project, request: &Request) -> Result<Affected, Refusal> {
    let config = project.config(&Overrides::default())?;
    let typed = TypedPaths::new(&project.root);
    let place = Place { root: &config.root, state_dir: &config.state_dir };
    // Whoever imports a renamed file by its old name is affected too.
    let since = |commit| changed_since(place, commit, true);
    let written: Vec<_> = match &request.changed {
        Changed::Paths(paths) => paths.iter().map(|path| typed.in_project(path)).collect(),
        Changed::Stdin => {
            read_stdin()?.iter().map(|path| typed.in_project_from_git(path)).collect()
        }
        Changed::Since(commit) => since(commit)?.into_iter().collect(),
        Changed::Open => since("HEAD")?.into_iter().collect(),
    };
    let changed = changed_paths(&config.root, written);
    if changed.is_empty() {
        return Ok(nothing_affected(&config.root, &config.test_reads, indexed_files(&config)));
    }
    if request.no_auto_index && !config.database.exists() {
        return Err(Refusal(format!(
            "codemap affected: no index to read at {}, and --no-auto-index forbids building one. Run `codemap` once to build the index, then re-run with --no-auto-index.",
            config.database.display()
        )));
    }
    let need = Need { reader: "This query", churn: false, no_update: request.no_auto_index };
    let max_depth = request.max_depth.unwrap_or(DEFAULT_MAX_DEPTH);
    let needed = codemap_part::Question::Affected { changed: changed.clone(), max_depth };
    let OpenPart { db, project_files } = open_for(&config, &need, &needed)?;
    let explain = |error: rusqlite::Error| Refusal(error.to_string());
    let coverage = IndexCoverage::read(&db).map_err(explain)?;
    let part = project_files.as_ref().map(|project_files| AffectedPart {
        project_files,
        coverage: AffectedCoverage {
            coverage: coverage.coverage,
            indexed_files: coverage.indexed_files as usize,
            include_set_files: coverage.include_set_files as usize,
            anchor_count: coverage.anchors.len(),
        },
    });
    let test_glob = request
        .test_glob
        .as_ref()
        .map(|glob| if glob.is_empty() { glob.clone() } else { typed.in_project(glob) });
    let project = AffectedProject {
        root: &config.root,
        modules: &codemap_index::modules(&config),
        test_reads: &config.test_reads,
        part,
    };
    let filter = TestFilter { glob: test_glob.as_deref(), is_glob_only: request.test_glob_only };
    let question = AffectedQuestion { changed: &changed, filter, max_depth: request.max_depth };
    affected(&db, &project, &question).map_err(|error| Refusal(error.to_string()))
}

/// Without a new index: there is nothing to look up in it.
fn indexed_files(config: &Config) -> usize {
    let count = |db: Connection| db.query_row("SELECT COUNT(*) FROM files", [], |row| row.get(0));
    codemap_db::open_read_only(&config.database).and_then(count).unwrap_or(0)
}

fn read_stdin() -> Result<Vec<String>, Refusal> {
    let mut bytes = Vec::new();
    std::io::stdin().read_to_end(&mut bytes).map_err(|error| Refusal(error.to_string()))?;
    Ok(String::from_utf8_lossy(&bytes).split('\n').map(|line| js::trim(line).to_owned()).collect())
}

/// Nothing if someone asks for help.
fn read_request(rest: &[String]) -> Result<Option<Request>, Refusal> {
    if rest.iter().any(|arg| matches!(&**arg, "--help" | "-h")) {
        return Ok(None);
    }
    let mut request = Request::default();
    let (mut paths, mut since) = (Vec::new(), None);
    let (mut from_stdin, mut is_json, mut with_summary) = (false, false, false);
    let mut left = rest.iter().map(String::as_str);
    while let Some(arg) = left.next() {
        let mut value = |expected: &str| {
            let value = left.next().filter(|value| !value.starts_with('-'));
            value.ok_or_else(|| refusal(&format!("\"{arg}\" requires {expected}.")))
        };
        match arg {
            "--stdin" => from_stdin = true,
            "--json" => is_json = true,
            "--with-summary" => with_summary = true,
            "--no-auto-index" => request.no_auto_index = true,
            "--test-glob-only" => request.test_glob_only = true,
            "--changed-since" => {
                let commit = value("a git ref (e.g. origin/main)")?;
                since = Some(commit.to_owned());
            }
            "--params" => {
                for param in value("key=value")?.split(',') {
                    read_param(&mut request, param)?;
                }
            }
            arg if arg.starts_with('-') => {
                return Err(refusal(&format!(
                    "unknown option \"{arg}\". Run `codemap affected --help` for usage."
                )));
            }
            path => paths.push(path.to_owned()),
        }
    }
    if from_stdin && !paths.is_empty() {
        return Err(refusal("pass positional paths OR --stdin, not both."));
    }
    if with_summary && !is_json {
        return Err(refusal("--with-summary requires --json."));
    }
    request.output = match (is_json, with_summary) {
        (false, _) => Output::Text,
        (true, false) => Output::Rows,
        (true, true) => Output::Everything,
    };
    request.changed = match since {
        _ if !paths.is_empty() => Changed::Paths(paths),
        _ if from_stdin => Changed::Stdin,
        Some(commit) => Changed::Since(commit),
        None => Changed::Open,
    };
    Ok(Some(request))
}

fn read_param(request: &mut Request, param: &str) -> Result<(), Refusal> {
    let (key, value) = param.split_once('=').unwrap_or((param, ""));
    match key {
        "" => {}
        "test_glob" => request.test_glob = Some(value.to_owned()),
        "max_depth" => {
            request.max_depth = Some(whole_number(value).ok_or_else(|| {
                refusal(&format!("--params max_depth=\"{value}\" must be a non-negative integer."))
            })?);
        }
        "test_glob_only" => {
            request.test_glob_only = match value {
                "true" | "1" => true,
                "false" | "0" => false,
                _ => {
                    return Err(refusal(&format!(
                        "--params test_glob_only=\"{value}\" must be true or false."
                    )));
                }
            };
        }
        "changed_files" => {
            return Err(refusal(
                "changed_files is built from stdin/git/positional paths — omit from --params.",
            ));
        }
        key => {
            return Err(refusal(&format!(
                "unknown --params key \"{key}\" (supported: test_glob, max_depth, test_glob_only)."
            )));
        }
    }
    Ok(())
}

fn refusal(problem: &str) -> Refusal {
    Refusal(format!("codemap affected: {problem}"))
}
