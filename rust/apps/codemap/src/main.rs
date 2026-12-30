mod agents;
mod aliases;
mod args;
mod changes;
mod gate;
mod impact;
mod index;
mod open;
mod output;
mod pr_comment;
mod query;
mod recipes;
mod schema;
mod skill;

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

use args::Args;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, TypedPaths, choose_root, paths, state};
use output::{note, print};

/// A release sets the version of its packages when it builds.
const VERSION: &str = match option_env!("CODEMAP_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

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
    let project = Project { args, root: root.path };
    match command {
        Some("--help" | "-h") => print(args::USAGE),
        Some("--version" | "-V" | "version") => print(VERSION),
        Some("agents") => return Ok(agents::run(&project.root, &args.rest[1..])),
        Some("changes") => return Ok(changes::run(&project)),
        Some("gate") => return Ok(gate::run(&project)),
        Some("pr-comment") => return Ok(pr_comment::run(&project)),
        Some("query") => return Ok(query::run(&project)),
        Some("rule") => return skill::run_rule(&args.rest[1..]),
        Some("skill") => return skill::run_skill(&args.rest[1..]),
        Some("recipes") => return Ok(recipes::run(&project)),
        Some("schema") => return Ok(schema::run(&project)),
        Some(alias) if aliases::recipe_of(alias).is_some() => {
            if asks_for_help {
                print(aliases::help(alias));
            } else {
                let args = Args { rest: aliases::as_query(&args.rest), ..args.clone() };
                return Ok(query::run(&Project { args: &args, ..project }));
            }
        }
        Some("impact") => return Ok(impact::run(&project)),
        _ => return index::run(&project),
    }
    Ok(ExitCode::SUCCESS)
}

struct Project<'a> {
    args: &'a Args,
    root: PathBuf,
}

struct Location {
    root: PathBuf,
    /// As it was named: a link says something else about another commit.
    state_dir: PathBuf,
    config_file: Option<PathBuf>,
}

impl Project<'_> {
    /// Reads the config.
    fn config(&self, overrides: &Overrides) -> Result<Config, Refusal> {
        let Location { root, state_dir, config_file } = self.location()?;
        Config::load(&root, &state_dir, config_file.as_deref(), overrides, &mut |line| note(line))
    }

    /// The state folder is created with it, because every command writes to it.
    fn location(&self) -> Result<Location, Refusal> {
        let location = self.find_location()?;
        state::prepare(&paths::canonical(&location.state_dir))?;
        Ok(location)
    }

    fn find_location(&self) -> Result<Location, Refusal> {
        let root = paths::canonical(&self.root);
        if !root.exists() {
            let root = root.display();
            return Err(Refusal(format!("Codemap: project folder {root} does not exist.")));
        }
        if !root.is_dir() {
            let root = root.display();
            return Err(Refusal(format!("Codemap: project folder {root} is not a folder.")));
        }
        let state_dir = state::folder(&root, self.args.state_dir.as_deref());
        let config_file =
            self.args.config.as_deref().map(|file| TypedPaths::new(&self.root).to_open(file));
        Ok(Location { root, state_dir, config_file })
    }

    /// Where the recipes of the project are, also if there is no config yet.
    fn state_dir(&self) -> PathBuf {
        state::folder(&self.root, self.args.state_dir.as_deref())
    }
}
