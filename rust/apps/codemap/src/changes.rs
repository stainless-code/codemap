//! `codemap changes`: facts about a change, for whoever reviews or continues it.

use std::process::ExitCode;

use codemap_changes::changes::{
    self, ChangeFacts, DEFAULT_BASE, DEFAULT_LIMIT, Question, SettingsOfChange,
};
use codemap_commits::Location;
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, state};
use codemap_text::js;

use crate::Project;
use crate::args::split_flag;
use crate::open::{Said, open_index_again};
use crate::output::{fail, note, print};

const USAGE: &str = include_str!("help/changes.txt");

struct Request {
    base: String,
    limit: Option<usize>,
    is_json: bool,
}

pub(crate) fn run(project: &Project) -> ExitCode {
    let request = match read_request(&project.args.rest[1..]) {
        Ok(Some(request)) => request,
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Err(refusal) => return fail(refusal, false),
    };
    let is_json = request.is_json;
    match answer(project, &request) {
        Ok(facts) if is_json => {
            let facts = serde_json::to_value(facts).expect("plain values");
            print(js::stringify(&facts));
            ExitCode::SUCCESS
        }
        Ok(facts) => {
            print(changes::render(&facts));
            ExitCode::SUCCESS
        }
        Err(refusal) => fail(refusal, is_json),
    }
}

/// Nothing if someone asks for help.
fn read_request(rest: &[String]) -> Result<Option<Request>, Refusal> {
    let refuse = |reason: &str| Err(Refusal(format!("codemap changes: {reason}")));
    let mut request =
        Request { base: DEFAULT_BASE.to_owned(), limit: Some(DEFAULT_LIMIT), is_json: false };
    let mut left = rest.iter();
    while let Some(arg) = left.next() {
        let (flag, inline) = split_flag(arg);
        let mut value = || inline.or_else(|| left.next().map(String::as_str));
        match flag {
            "--help" | "-h" => return Ok(None),
            "--json" => request.is_json = true,
            "--base" => match value().filter(|base| !base.is_empty() && !base.starts_with('-')) {
                Some(base) => base.clone_into(&mut request.base),
                None => return refuse("\"--base\" needs a branch, tag or commit."),
            },
            "--limit" => match value().and_then(|limit| js::trim(limit).parse::<i64>().ok()) {
                Some(-1) => request.limit = None,
                Some(limit) if limit >= 0 => request.limit = usize::try_from(limit).ok(),
                _ => return refuse("\"--limit\" needs a whole number, or -1 for all."),
            },
            flag if flag.starts_with('-') => {
                return refuse(&format!(
                    "unknown option \"{flag}\". See `codemap changes --help`."
                ));
            }
            flag => {
                return refuse(&format!("unexpected \"{flag}\". A ref goes after --base."));
            }
        }
    }
    Ok(Some(request))
}

fn answer(project: &Project, request: &Request) -> Result<ChangeFacts, Refusal> {
    let place = project.find_location()?;
    let (root, state_dir) = (&place.root, &place.state_dir);
    let base = changes::find_base(root, &request.base)?;
    let location = Location { root, state_dir, config_file: place.config_file.as_deref() };
    let mut warn = |line: &str| note(line);
    let settings = SettingsOfChange::read(location, &base.commit, None, &mut warn)?;
    let user = settings.user.clone();
    let config = Config::resolve(root, state_dir, user, &Overrides::default(), &mut warn)?;
    state::prepare(&config.state_dir)?;
    let need = Need { reader: "codemap changes", churn: false, no_update: false };
    let said = Said::default();
    let open = || open_index_again(&config, &need, &said);
    let question = Question { config: &config, base, settings, limit: request.limit };
    changes::find_facts(question, open, &mut |line| note(line))
        .map_err(|problem| Refusal(problem.to_string()))
}
