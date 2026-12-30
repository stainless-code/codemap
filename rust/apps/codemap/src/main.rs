mod agents;
mod aliases;
mod apply;
mod args;
mod changes;
mod context;
mod explore;
mod impact;
mod index;
mod ingest_coverage;
mod open;
mod output;
mod pr_comment;
mod query;
mod recipes;
mod removed;
mod schema;
mod search;
mod servers;
mod show;
mod skill;
mod trace;
mod verify;

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

use args::Args;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, TypedPaths, VERSION, choose_root, paths, state};
use output::{note, print};

fn main() -> ExitCode {
    let args: Vec<String> =
        env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).collect();
    match run(&args::read(&args)) {
        Ok(code) => code,
        Err(refusal) => {
            note(&refusal);
            ExitCode::FAILURE
        }
    }
}

fn run(args: &Args) -> Result<ExitCode, Refusal> {
    let command = args.rest.first().map(String::as_str);
    let asks_for_help = args
        .rest
        .iter()
        .take_while(|arg| *arg != "--")
        .any(|arg| matches!(&**arg, "--help" | "-h"));
    let needs_no_project =
        matches!(command, Some("--version" | "-V" | "version" | "skill" | "rule"));
    let root = choose_root(args.root.as_deref(), args.state_dir.as_deref());
    if root.is_above_here && !asks_for_help && !needs_no_project {
        note(format!(
            "codemap: the project is {}. For this folder alone, add --root .",
            root.path.display()
        ));
    }
    let project = Project { args, root: root.path, is_above_here: root.is_above_here };
    match command {
        Some("--help" | "-h") => print(args::USAGE),
        Some("--version" | "-V" | "version") => print(VERSION),
        Some("context") => return Ok(context::run(&project)),
        Some("agents") => return Ok(agents::run(&project.root, &args.rest[1..])),
        Some("mcp") => return servers::mcp(&project),
        Some(servers::INDEX) => return servers::index(&project),
        Some("ingest-coverage") => return ingest_coverage::run(&project),
        Some("changes") => return Ok(changes::run(&project)),
        Some("pr-comment") => return Ok(pr_comment::run(&project)),
        Some("query") => return Ok(query::run(&project)),
        Some("impact") => return Ok(impact::run(&project)),
        Some("trace") => return Ok(trace::run(&project)),
        Some("explore") => return Ok(explore::run(&project)),
        Some("rule") => return skill::run_rule(&args.rest[1..]),
        Some("serve") => return servers::serve(&project),
        Some("skill") => return skill::run_skill(&args.rest[1..], &project.state_dir()),
        Some("recipes") => return Ok(recipes::run(&project)),
        Some("schema") => return Ok(schema::run(&project)),
        Some("search") => return Ok(search::run(&project)),
        Some("show") => return Ok(show::run(&project)),
        Some("verify") => return Ok(verify::run(&project)),
        Some(alias) if aliases::recipe_of(alias).is_some() => {
            if asks_for_help {
                print(aliases::help(alias));
            } else {
                let args = Args { rest: aliases::as_query(&args.rest), ..args.clone() };
                return Ok(query::run(&Project { args: &args, ..project }));
            }
        }
        Some("apply" | "rename") => return apply::run(&project),
        _ => return index::run(&project),
    }
    Ok(ExitCode::SUCCESS)
}

struct Project<'a> {
    args: &'a Args,
    root: PathBuf,
    is_above_here: bool,
}

/// Where a project keeps what codemap needs.
struct Location {
    root: PathBuf,
    state_dir: PathBuf,
    /// `--config`
    config_file: Option<PathBuf>,
}

impl Project<'_> {
    /// Reads the config. The state folder is created with it, because almost
    /// every command writes to it.
    fn config(&self, overrides: &Overrides) -> Result<Config, Refusal> {
        let location = self.location()?;
        state::prepare(&location.state_dir)?;
        location.config(overrides)
    }

    /// For a command that writes nothing.
    fn config_to_read(&self) -> Result<Config, Refusal> {
        self.location()?.config(&Overrides::default())
    }

    fn location(&self) -> Result<Location, Refusal> {
        let root = paths::canonical(&self.root);
        if !root.exists() {
            let root = root.display();
            return Err(Refusal(format!("Codemap: project folder {root} does not exist.")));
        }
        if !root.is_dir() {
            let root = root.display();
            return Err(Refusal(format!("Codemap: project folder {root} is not a folder.")));
        }
        let state_dir = paths::canonical(&state::folder(&root, self.args.state_dir.as_deref()));
        let typed = TypedPaths::new(&self.root);
        let config_file = self.args.config.as_deref().map(|file| typed.to_open(file));
        Ok(Location { root, state_dir, config_file })
    }

    /// Where the recipes of the project are, also if there is no config yet.
    fn state_dir(&self) -> PathBuf {
        state::folder(&self.root, self.args.state_dir.as_deref())
    }
}

impl Location {
    fn config(&self, overrides: &Overrides) -> Result<Config, Refusal> {
        let file = self.config_file.as_deref();
        Config::load(&self.root, &self.state_dir, file, overrides, &mut |line| note(line))
    }
}
