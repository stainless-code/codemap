//! `codemap verify`

use std::fs;
use std::process::ExitCode;

use codemap_answers::sql;
use codemap_index::Need;
use codemap_project::TypedPaths;
use codemap_project::config::Overrides;
use codemap_query::verify::{
    Citations, Report, Status, Surface, Verified, WhyUnknown, is_signal_id,
};
use codemap_recipes::Catalog;
use codemap_text::js;

use crate::Project;
use crate::args::split_flag;
use crate::open::open_index;
use crate::output::{explain, json_lines, note, print};

const USAGE: &str = include_str!("help/verify.txt");
const NOTHING_CITED: &str = "no citation tokens found. Pass --cite <signal_id>, or cite findings in the --doc with their `sig_` id.";

#[derive(Default)]
struct Request<'a> {
    surface: &'a str,
    cites: Vec<&'a str>,
    docs: Vec<&'a str>,
    is_json: bool,
    no_update: bool,
}

/// 1 is for a citation that isn't valid, so everything else is 2.
pub(crate) fn run(project: &Project) -> ExitCode {
    let rest = &project.args.rest[1..];
    if rest.iter().any(|arg| matches!(&**arg, "--help" | "-h")) {
        print(USAGE.trim_ascii_end());
        return ExitCode::SUCCESS;
    }
    let request = match Request::read(rest) {
        Ok(request) => request,
        Err(reason) => {
            note(format!("codemap verify: {reason}\nRun codemap verify --help for usage."));
            return ExitCode::from(2);
        }
    };
    match request.answer(project) {
        Ok(report) => {
            print(if request.is_json { json_lines(&report) } else { to_text(&report) });
            if report.ok { ExitCode::SUCCESS } else { ExitCode::FAILURE }
        }
        Err(reason) => {
            explain(reason, request.is_json);
            ExitCode::from(2)
        }
    }
}

impl<'a> Request<'a> {
    fn read(rest: &'a [String]) -> Result<Self, String> {
        let mut request = Self::default();
        let mut left = rest.iter();
        while let Some(arg) = left.next() {
            let (flag, inline) = split_flag(arg);
            let mut value = || match inline.or_else(|| left.next().map(String::as_str)) {
                None => Err(format!("{flag} needs a value.")),
                Some(value) if inline.is_none() && value.len() > 1 && value.starts_with('-') => {
                    Err(format!(
                        "{flag} needs a value. For one that starts with a dash, use {flag}={value}."
                    ))
                }
                Some(value) => Ok(value),
            };
            match flag {
                "--surface" => request.surface = value()?,
                "--cite" => request.cites.push(value()?),
                "--doc" => request.docs.push(value()?),
                "--json" | "--no-auto-index" if inline.is_some() => {
                    return Err(format!("{flag} takes no value."));
                }
                "--json" => request.is_json = true,
                "--no-auto-index" => request.no_update = true,
                flag if flag.starts_with('-') => return Err(format!("unknown option \"{flag}\".")),
                extra => return Err(format!("unexpected argument \"{extra}\".")),
            }
        }
        request.check()?;
        Ok(request)
    }

    fn check(&self) -> Result<(), String> {
        let is_blank = |path: &str| js::trim(path).is_empty();
        if is_blank(self.surface) {
            return Err("--surface <file> is required. Write one with `codemap query --recipe <id> --surface <file>`.".to_owned());
        }
        if let Some(cite) = self.cites.iter().find(|cite| !is_signal_id(cite)) {
            return Err(format!(
                "--cite \"{cite}\" is not a signal_id. Cite the `sig_` id exactly as the surface records it."
            ));
        }
        if self.docs.iter().any(|doc| is_blank(doc)) {
            return Err("--doc requires a path.".to_owned());
        }
        if self.cites.is_empty() && self.docs.is_empty() {
            return Err("nothing to check. Pass --cite <signal_id> and/or --doc <path>.".to_owned());
        }
        Ok(())
    }

    fn answer(&self, project: &Project) -> Result<Report, String> {
        let typed = TypedPaths::new(&project.root);
        let surface = self.read_surface(&typed)?;
        let citations = self.find_citations(&typed)?;
        let config = project.config(&Overrides::default()).map_err(|refusal| refusal.0)?;
        let need = Need {
            reader: "This query",
            churn: sql::reads_churn(&surface.sql),
            no_update: self.no_update,
        };
        let db = open_index(&config, &need).map_err(|refusal| refusal.0)?;
        let catalog = Catalog::load(&config.state_dir);
        codemap_query::verify::verify(
            &surface,
            self.surface,
            citations,
            &catalog,
            &db,
            &config,
            None,
        )
    }

    fn read_surface(&self, typed: &TypedPaths) -> Result<Surface, String> {
        let called = format!("decision surface \"{}\"", self.surface);
        let cannot = |reason: String| format!("codemap verify: cannot read {called}: {reason}");
        let text =
            fs::read(typed.to_open(self.surface)).map_err(|error| cannot(error.to_string()))?;
        let document = serde_json::from_slice(&text).map_err(|error| cannot(error.to_string()))?;
        Surface::read(&document, &called)
    }

    fn find_citations(&self, typed: &TypedPaths) -> Result<Citations, String> {
        let mut citations = Citations::default();
        for cite in &self.cites {
            citations.add(cite, "--cite");
        }
        for doc in &self.docs {
            let text = fs::read(typed.to_open(doc))
                .map_err(|error| format!("codemap verify: cannot read --doc \"{doc}\": {error}"))?;
            citations.scan(&String::from_utf8_lossy(&text), doc);
        }
        if citations.is_empty() {
            return Err(format!("codemap verify: {NOTHING_CITED}"));
        }
        Ok(citations)
    }
}

fn to_text(report: &Report) -> String {
    let Report { surface, surface_version, counts, .. } = report;
    let mut lines = vec![
        format!("Decision surface: {surface} (version {surface_version})"),
        String::new(),
        format!("{:8}{:38}DETAIL", "STATUS", "SIGNAL ID"),
    ];
    lines.extend(report.citations.iter().map(|cited| {
        let status = match cited.status {
            Status::Valid => "valid",
            Status::Stale => "stale",
            Status::Unknown => "unknown",
        };
        format!("{status:8}{:38}{}", cited.signal_id, detail(cited))
    }));
    lines.push(format!(
        "\n{} citation(s): {} valid, {} stale, {} unknown.",
        counts.total, counts.valid, counts.stale, counts.unknown
    ));
    lines.join("\n")
}

fn detail(cited: &Verified) -> String {
    let row = cited.row.as_ref().map_or_default(|row| {
        format!("{} {}", row.recipe_id.as_deref().unwrap_or("(ad-hoc SQL)"), row.row_key)
    });
    match (cited.status, cited.reason) {
        (_, Some(WhyUnknown::Malformed)) => "malformed citation id".to_owned(),
        (_, Some(WhyUnknown::NotInSurface)) => "not in this surface".to_owned(),
        (_, Some(WhyUnknown::Missing)) => row + " - no longer in the index",
        (Status::Stale, _) => row + " - evidence changed",
        _ => row,
    }
}
