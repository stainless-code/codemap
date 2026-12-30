mod agents;
mod args;
mod index;
mod open;
mod output;
mod query;
mod servers;
mod skill;

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;

use args::Args;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, choose_root, paths, state};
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
        Some("--version" | "-V" | "version") => print(env!("CARGO_PKG_VERSION")),
        Some("agents") => return Ok(agents::run(&project.root, &args.rest[1..])),
        Some("mcp") => return servers::mcp(&project),
        Some(servers::INDEX) => return servers::index(&project),
        Some("query") => return Ok(query::run(&project)),
        Some("rule") => return skill::run_rule(&args.rest[1..]),
        Some("serve") => return servers::serve(&project),
        Some("skill") => return skill::run_skill(&args.rest[1..]),
        _ => return index::run(&project),
    }
    Ok(ExitCode::SUCCESS)
}

struct Project<'a> {
    args: &'a Args,
    root: PathBuf,
    is_above_here: bool,
}

impl Project<'_> {
    /// Reads the config. The state folder is created with it, because every
    /// command writes to it.
    fn config(&self, overrides: &Overrides) -> Result<Config, Refusal> {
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
        state::prepare(&state_dir)?;
        let file = self.args.config.as_deref().map(|file| self.to_open(file));
        Config::load(&root, &state_dir, file.as_deref(), overrides, &mut |line| note(line))
    }

    /// A path that someone typed counts from the current folder, or else from
    /// the project.
    fn to_open(&self, typed: &str) -> PathBuf {
        let here = paths::resolve(&env::current_dir().unwrap_or_default(), typed);
        let in_project = paths::resolve(&self.root, typed);
        if !here.exists() && in_project.exists() { in_project } else { here }
    }
}
