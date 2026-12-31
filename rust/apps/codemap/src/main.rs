mod affected;
mod agents;
mod aliases;
mod apply;
mod args;
mod changes;
mod context;
mod explore;
mod file;
mod gate;
mod impact;
mod index;
mod ingest_coverage;
mod open;
mod output;
mod pr_comment;
mod query;
mod recipes;
mod schema;
mod search;
mod servers;
mod show;
mod skill;
mod trace;
mod unlock;
mod verify;

use std::env;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use args::Args;
use codemap_answers::{ANSWER_FORMAT, VersionAnswer};
use codemap_index::{remove_old_bases, replace_if_damaged};
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, TypedPaths, VERSION, choose_root, paths, state};
use codemap_text::js;
use output::{note, print};

fn main() -> ExitCode {
    let args: Vec<String> =
        env::args_os().skip(1).map(|arg| arg.to_string_lossy().into_owned()).collect();
    let args = args::read(&args);
    let result = run(&args);
    let code = match result {
        Ok(code) => code,
        Err(refusal) => {
            note(&refusal);
            ExitCode::FAILURE
        }
    };
    if codemap_db::has_met_damage() {
        replace_damaged_index(&args);
    }
    code
}

/// The answer is lost, but the next one isn't.
fn replace_damaged_index(args: &Args) {
    let root = choose_root(args.root.as_deref(), args.state_dir.as_deref()).path;
    let project = Project { args, root, is_above_here: false };
    if let Ok(config) = project.config_to_read()
        && let Err(problem) = replace_if_damaged(&config, &mut open::print_note)
    {
        note(problem);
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
    let is_for_server = matches!(command, Some(codemap_serve::INDEX | codemap_serve::BASE_INDEX));
    if !is_for_server {
        codemap_pin::follow(&root.path, args.state_dir.as_deref())?;
    }
    let project = Project { args, root: root.path, is_above_here: root.is_above_here };
    match command {
        Some("--help" | "-h") => print(args::USAGE),
        Some("--version" | "-V" | "version")
            if args.rest[1..].iter().any(|arg| arg == "--json") =>
        {
            print(js::stringify(&VersionAnswer { version: VERSION, answer_format: ANSWER_FORMAT }));
        }
        Some("--version" | "-V" | "version") => print(VERSION),
        Some("context") => return Ok(context::run(&project)),
        Some("agents") => return Ok(agents::run(&project.root, &args.rest[1..])),
        Some("mcp") => return servers::mcp(&project),
        Some(codemap_serve::INDEX) => return servers::index(&project),
        Some(codemap_serve::BASE_INDEX) => return servers::base_index(&project),
        Some("ingest-coverage") => return ingest_coverage::run(&project),
        Some("changes") => return Ok(changes::run(&project)),
        Some("gate") => return Ok(gate::run(&project)),
        Some("pr-comment") => return Ok(pr_comment::run(&project)),
        Some("query") => return Ok(query::run(&project)),
        Some("affected") => return Ok(affected::run(&project)),
        Some("impact") => return Ok(impact::run(&project)),
        Some("trace") => return Ok(trace::run(&project)),
        Some("explore") => return Ok(explore::run(&project)),
        Some("rule") => return skill::run_rule(&args.rest[1..]),
        Some("serve") => return servers::serve(&project),
        Some("watch") => return servers::watch(&project),
        Some("skill") => return skill::run_skill(&args.rest[1..], &project.state_dir()),
        Some("recipes") => return Ok(recipes::run(&project)),
        Some("schema") => return Ok(schema::run(&project)),
        Some("search") => return Ok(search::run(&project)),
        Some("file") => return Ok(file::run(&project)),
        Some("show") => return Ok(show::run(&project)),
        Some("unlock") => return unlock::run(&project),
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
        Some("move") => return apply::run_move(&project),
        _ => return index::run(&project),
    }
    Ok(ExitCode::SUCCESS)
}

/// Every command that writes to the state folder starts with this, so the first
/// one of a new version removes what others left. That costs one look into a
/// folder.
fn prepare(state_dir: &Path) -> Result<(), Refusal> {
    state::prepare(state_dir)?;
    remove_old_bases(state_dir);
    Ok(())
}

struct Project<'a> {
    args: &'a Args,
    root: PathBuf,
    is_above_here: bool,
}

/// Where a project keeps what codemap needs.
struct Location {
    root: PathBuf,
    /// As it was named: a link says something else about another commit.
    state_dir: PathBuf,
    /// `--config`
    config_file: Option<PathBuf>,
}

impl Location {
    fn config(&self, overrides: &Overrides) -> Result<Config, Refusal> {
        let Self { root, state_dir, config_file } = self;
        Config::load(root, state_dir, config_file.as_deref(), overrides, &mut |line| note(line))
    }
}

impl Project<'_> {
    /// Reads the config, and creates the state folder if nothing is wrong with it.
    fn config(&self, overrides: &Overrides) -> Result<Config, Refusal> {
        let config = self.find_location()?.config(overrides)?;
        prepare(&config.state_dir)?;
        Ok(config)
    }

    /// For a command that writes nothing.
    fn config_to_read(&self) -> Result<Config, Refusal> {
        self.find_location()?.config(&Overrides::default())
    }

    /// The state folder is created with it, because a server writes to it.
    fn location(&self) -> Result<Location, Refusal> {
        let location = self.find_location()?;
        prepare(&paths::canonical(&location.state_dir))?;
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
        state::check_folder(&state_dir)?;
        let config_file =
            self.args.config.as_deref().map(|file| TypedPaths::new(&self.root).to_open(file));
        Ok(Location { root, state_dir, config_file })
    }

    /// Where the recipes of the project are, also if there is no config yet.
    fn state_dir(&self) -> PathBuf {
        state::folder(&self.root, self.args.state_dir.as_deref())
    }
}
