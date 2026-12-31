//! `codemap affected`: the test files that a change concerns.

use std::io::Read;
use std::process::ExitCode;

use codemap_commits::{Place, changed_since};
use codemap_impact::{
    Affected, AffectedProject, AffectedQuestion, TestFilter, affected, changed_paths,
    concerns_packages, nothing_affected,
};
use codemap_index::{Need, checkout_without_importers, count_files};
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths, paths};
use codemap_text::js;

use crate::Project;
use crate::args::whole_number;
use crate::open::{open_imports, open_index};
use crate::output::{fail, note, print};

const USAGE: &str = include_str!("help/affected.txt");

#[derive(Debug, Default)]
struct Request {
    changed: Changed,
    /// Names of packages, with `--package`.
    packages: Vec<String>,
    test_glob: Option<String>,
    test_glob_only: bool,
    max_depth: Option<u32>,
    output: Output,
    no_auto_index: bool,
    with_types: bool,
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
        Output::Everything => return print(js::stringify(found)),
        Output::Rows => {
            if !found.actions.is_empty() {
                note(format!("@codemap/actions {}", js::stringify(&found.actions)));
            }
            return print(js::stringify(&found.matches));
        }
        Output::Text => {}
    }
    for test in &found.matches {
        let fallback = test.package_fallback.as_ref();
        let fallback =
            fallback.map_or_else(String::new, |import| format!("\twhole package: {import}"));
        let loaded = test.loaded_through.as_ref();
        let loaded = loaded.map_or_else(String::new, |file| format!("\tthrough {file}"));
        let types = if test.only_types { "\tonly types" } else { "" };
        print(format!(
            "{}\t(depth {}){fallback}{loaded}{types}",
            test.test_path, test.impact_depth
        ));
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
        Changed::Stdin => read_stdin()?
            .iter()
            .map(|path| typed.in_project_from_git(&paths::unquoted(path)))
            .collect(),
        Changed::Since(commit) => since(commit)?.into_iter().collect(),
        Changed::Open => since("HEAD")?.into_iter().collect(),
    };
    let changed = changed_paths(&config.root, written);
    let are_typed = matches!(request.changed, Changed::Paths(_) | Changed::Stdin);
    for path in changed.iter().filter(|_| are_typed) {
        if let Some(checkout) = checkout_without_importers(&config, path) {
            let checkout = checkout.display();
            return Err(refusal(&format!(
                "`{path}` belongs to another checkout, {checkout}, which isn't in this index. Ask there, with `codemap --root {checkout} affected …`."
            )));
        }
    }
    if changed.is_empty() && request.packages.is_empty() {
        return Ok(nothing_affected(
            &config.root,
            &config.test_reads,
            count_files(&config.database),
        ));
    }
    if request.no_auto_index && !config.database.exists() {
        return Err(Refusal(format!(
            "codemap affected: no index to read at {}, and --no-auto-index forbids building one. Run `codemap` once to build the index, then re-run with --no-auto-index.",
            config.database.display()
        )));
    }
    let need = Need { reader: "This query", churn: false, no_update: request.no_auto_index };
    let open = if !request.packages.is_empty() || concerns_packages(&changed) {
        open_index
    } else {
        open_imports
    };
    let db = open(&config, &need)?;
    let test_glob = request
        .test_glob
        .as_ref()
        .map(|glob| if glob.is_empty() { glob.clone() } else { typed.in_project(glob) });
    let project = AffectedProject {
        root: &config.root,
        modules: &codemap_index::modules(&config),
        test_reads: &config.test_reads,
    };
    let filter = TestFilter { glob: test_glob.as_deref(), is_glob_only: request.test_glob_only };
    let since = if let Changed::Since(commit) = &request.changed { Some(&**commit) } else { None };
    let max_depth = request.max_depth;
    let question = AffectedQuestion {
        changed: &changed,
        packages: &request.packages,
        are_typed,
        filter,
        since,
        max_depth,
        with_types: request.with_types,
    };
    affected(&db, &project, &question).map_err(|error| Refusal(error.to_string()))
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
            "--with-types" => request.with_types = true,
            "--no-auto-index" => request.no_auto_index = true,
            "--test-glob-only" => request.test_glob_only = true,
            "--changed-since" => {
                let commit = value("a git ref (e.g. origin/main)")?;
                since = Some(commit.to_owned());
            }
            "--package" => request.packages.push(value("the name of a package")?.to_owned()),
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
        None if !request.packages.is_empty() => Changed::Paths(Vec::new()),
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
