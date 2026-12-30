//! `codemap agents`: tells coding agents about codemap.

use std::env;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use codemap_agents::{
    AgentFile, Format, Install, OldFile, OldState, SHARED_SKILLS, Server, Status, TOOLS, Tool,
    detect_tools, find_old_setup, find_old_user_wide_file, install, status, uninstall,
};
use codemap_project::{Refusal, paths};
use codemap_text::js;

use crate::output::{note, print};

/// What a wrong command line gets, with a line that leads to the help.
enum Problem {
    Usage(String),
    Other(Refusal),
}

impl From<Refusal> for Problem {
    fn from(refusal: Refusal) -> Self {
        Self::Other(refusal)
    }
}

/// Whether everything is as asked.
type Outcome = Result<bool, Problem>;

pub(crate) fn run(root: &Path, args: &[String]) -> ExitCode {
    let wants_help = args.iter().any(|arg| matches!(&**arg, "--help" | "-h"));
    let Some((name, args)) = args.split_first().filter(|_| !wants_help) else {
        print(usage());
        return ExitCode::SUCCESS;
    };
    let root = paths::resolve(root, "");
    let outcome = match &**name {
        "install" => run_install(&root, args),
        "status" => run_status(&root, args),
        "uninstall" => run_uninstall(&root, args),
        "init" => Err(Problem::Usage("`agents init` is gone. Use `codemap agents install`, and `codemap agents uninstall` first where `init` ran before.".to_owned())),
        name => Err(Problem::Usage(format!("unknown command \"agents {name}\"."))),
    };
    match outcome {
        Ok(true) => return ExitCode::SUCCESS,
        Ok(false) => {}
        Err(Problem::Usage(reason)) => {
            note(format!("codemap: {reason}\nRun `codemap agents --help` for usage."));
        }
        Err(Problem::Other(Refusal(reason))) => {
            let prefix = if reason.starts_with("codemap") { "" } else { "codemap: " };
            note(format!("{prefix}{reason}"));
        }
    }
    ExitCode::FAILURE
}

fn usage() -> String {
    let tools: Vec<String> = TOOLS
        .iter()
        .map(|Tool { id, skills, pointer, mcp, .. }| {
            let also = pointer.map_or_else(String::new, |file| format!(" and a line in {file}"));
            let server = mcp.as_ref().map_or_else(String::new, |mcp| {
                let shown = if mcp.format == Format::Toml { " (shown, not written)" } else { "" };
                format!(", MCP: {}{shown}", mcp.path)
            });
            format!("  {id:12} {skills}{also}{server}")
        })
        .collect();
    format!(
        "Usage: codemap agents install [--detect] [--agent <ids>] [--mcp [--print]]
       codemap agents install --dir <folder>
       codemap agents status [--dir <folder>]
       codemap agents uninstall [--dir <folder>]

Tells coding agents about Codemap with one small skill. It says when to use
Codemap and to run `codemap skill`, which prints the text of your version.

install    Writes the skill to {SHARED_SKILLS}, which most tools read.
  --detect       Also for each tool that is set up in this project.
  --agent <ids>  Only for these tools, separated by commas or repeated.
  --dir <folder> Only into this skills folder. Use it for other tools, and for
                 the skills folder of your user account.
  --mcp          Also the MCP server, for the tools of --detect or --agent.
  --print        With --mcp: show the MCP entries and write nothing.

status     Shows each file, whether it is up to date or changed by hand, and
           which version of Codemap wrote last.
           Exits 1 unless everything is there and up to date.

uninstall  Removes what install wrote, and what the old `agents init` wrote.
           A file you changed stays and is named, and the exit code is 1.

Tools:
{}

Files that Codemap didn't write are never touched, and nothing asks questions.",
        tools.join("\n")
    )
}

/// The options of all three commands. Each one refuses what isn't its own.
#[derive(Default)]
struct Options {
    agents: Vec<String>,
    detect: bool,
    folder: Option<PathBuf>,
    mcp: bool,
    print: bool,
}

impl Options {
    fn read(args: &[String], known: &[&str]) -> Result<Self, Problem> {
        let mut options = Self::default();
        let mut left = args.iter();
        while let Some(arg) = left.next() {
            let (name, given) = match arg.split_once('=') {
                Some((name, value)) if name.starts_with("--") => (name, Some(value)),
                _ => (&**arg, None),
            };
            if arg == "--" || !arg.starts_with('-') || arg == "-" {
                let word = if arg == "--" { left.next() } else { Some(arg) };
                let Some(word) = word else { break };
                return Err(Problem::Usage(format!("unexpected argument \"{word}\".")));
            }
            if !known.contains(&name) {
                return Err(Problem::Usage(format!("unknown option \"{name}\".")));
            }
            let flag = match name {
                "--detect" => &mut options.detect,
                "--mcp" => &mut options.mcp,
                "--print" => &mut options.print,
                _ => {
                    let value = match given {
                        Some(value) => value,
                        None => left
                            .next()
                            .filter(|value| !value.starts_with('-'))
                            .ok_or_else(|| Problem::Usage(format!("{name} needs a value.")))?,
                    };
                    if name == "--dir" {
                        options.folder = Some(read_folder(value)?);
                    } else {
                        options.agents.push(value.to_owned());
                    }
                    continue;
                }
            };
            if given.is_some() {
                return Err(Problem::Usage(format!("{name} takes no value.")));
            }
            *flag = true;
        }
        Ok(options)
    }
}

fn read_folder(value: &str) -> Result<PathBuf, Problem> {
    if value.is_empty() || value.starts_with('~') {
        return Err(Problem::Usage(format!(
            "--dir needs the path of a skills folder. Got \"{value}\", which your shell didn't fill in."
        )));
    }
    Ok(paths::resolve(&env::current_dir().unwrap_or_default(), value))
}

fn named_tools(values: &[String]) -> Result<Vec<&'static Tool>, Problem> {
    let names = values.iter().flat_map(|value| value.split(',')).map(js::trim);
    names
        .map(|name| {
            TOOLS.iter().find(|tool| tool.id == name).ok_or_else(|| {
                let ids = TOOLS.each_ref().map(|tool| tool.id).join(", ");
                Problem::Usage(format!(
                    "unknown agent \"{name}\". Known: {ids}. For another tool, name its skills folder with --dir."
                ))
            })
        })
        .collect()
}

fn print_files(files: &[AgentFile]) {
    for AgentFile { state, path, note } in files {
        let why = note.as_ref().map_or_else(String::new, |note| format!(": {note}"));
        print(format!("  {state:11}  {path}{why}"));
    }
}

fn print_snippets(server: &Server, tools: &[&Tool]) {
    for (file, text) in server.snippets(tools) {
        print(format!("\n{file}\n\n{text}"));
    }
}

fn is_all_done(files: &[AgentFile]) -> bool {
    !files.iter().any(AgentFile::is_kept)
}

fn run_install(root: &Path, args: &[String]) -> Outcome {
    let known = ["--agent", "--detect", "--dir", "--mcp", "--print"];
    let Options { agents, detect, folder, mcp, print: only_prints } = Options::read(args, &known)?;
    let named = named_tools(&agents)?;
    if folder.is_some() && (detect || mcp || !named.is_empty()) {
        return Err(Problem::Usage(
            "--dir goes alone, without --detect, --agent or --mcp.".to_owned(),
        ));
    }
    if only_prints && !mcp {
        return Err(Problem::Usage("--print goes with --mcp.".to_owned()));
    }
    if mcp && !detect && named.is_empty() {
        return Err(Problem::Usage("--mcp needs to know the tools. Add --detect for the ones set up here, or --agent <ids>.".to_owned()));
    }
    if let Some(folder) = folder {
        let files = install(&Install {
            root,
            tools: Vec::new(),
            includes_shared: false,
            folder: Some(&folder),
            server: None,
        })?;
        print_files(&files);
        print(format!("Check it with: codemap agents status --dir {}", folder.display()));
        return Ok(is_all_done(&files));
    }
    let detected = detect_tools(root);
    let includes_shared = detect || named.is_empty();
    let mut tools: Vec<&Tool> = Vec::new();
    for tool in named.into_iter().chain(detected.iter().copied().filter(|_| detect)) {
        if !tools.iter().any(|known| known.id == tool.id) {
            tools.push(tool);
        }
    }
    let server = mcp.then(|| Server::in_project(root));
    if let Some(server) = server.as_ref().filter(|_| only_prints) {
        print_snippets(server, &tools);
        print_without_mcp(&tools);
        return Ok(true);
    }
    refuse_over_old_setup(root)?;
    let server = server.as_ref();
    let files =
        install(&Install { root, tools: tools.clone(), includes_shared, folder: None, server })?;
    print_files(&files);
    if tools.is_empty() {
        print_unreached(&detected);
    }
    if let Some(server) = server {
        print_without_mcp(&tools);
        let is_shown =
            |tool: &&Tool| tool.mcp.as_ref().is_some_and(|mcp| mcp.format == Format::Toml);
        let shown: Vec<&Tool> = tools.into_iter().filter(is_shown).collect();
        if !shown.is_empty() {
            print("\nCodemap doesn't edit this file. Add the entry yourself:");
            print_snippets(server, &shown);
        }
    }
    Ok(is_all_done(&files))
}

fn refuse_over_old_setup(root: &Path) -> Result<(), Problem> {
    let is_removable = |old: &OldFile| matches!(old.state, OldState::Removable(_));
    if find_old_setup(root).iter().any(is_removable) {
        return Err(Problem::Usage("the old `codemap agents init` set this project up. Run `codemap agents uninstall` first, then this again.".to_owned()));
    }
    Ok(())
}

fn print_unreached(tools: &[&Tool]) {
    for Tool { id, name, skills, .. } in tools.iter().filter(|tool| tool.skills != SHARED_SKILLS) {
        print(format!(
            "{name} is set up here too, but reads {skills} instead. Add it with: codemap agents install --agent {id}"
        ));
    }
}

fn print_without_mcp(tools: &[&Tool]) {
    if tools.is_empty() {
        print("No tool is set up here, so there is no MCP entry. Name the tool with --agent.");
    }
    for tool in tools.iter().filter(|tool| tool.mcp.is_none()) {
        print(format!("{} gets no MCP entry: Codemap knows no MCP config for it.", tool.id));
    }
}

fn run_status(root: &Path, args: &[String]) -> Outcome {
    let folder = Options::read(args, &["--dir"])?.folder;
    let Status { mut files, versions } = status(root, folder.as_deref())?;
    let mut is_done = files.iter().all(|file| file.state == "up to date");
    let mut is_installed = !files.is_empty();
    if folder.is_none() {
        for OldFile { path, state } in find_old_setup(root) {
            if files.iter().any(|file| file.path == path) {
                continue;
            }
            if !matches!(state, OldState::NeverOurs(_)) {
                is_done = false;
                is_installed = true;
            }
            files.push(describe_old(path, state));
        }
    }
    print_files(&files);
    if !is_installed {
        print("Nothing is installed here. Start with: codemap agents install");
        return Ok(false);
    }
    if !versions.is_empty() {
        print(format!("Last written by Codemap {}", versions.join(" and ")));
    }
    Ok(is_done)
}

fn describe_old(path: &str, state: OldState) -> AgentFile {
    let path = path.to_owned();
    match state {
        OldState::Kept(note) | OldState::NeverOurs(note) => AgentFile::kept(path, note),
        OldState::Removable(_) => AgentFile {
            state: "old way",
            path,
            note: Some(
                "from `codemap agents init`. Remove it with `codemap agents uninstall`".to_owned(),
            ),
        },
    }
}

fn run_uninstall(root: &Path, args: &[String]) -> Outcome {
    let folder = Options::read(args, &["--dir"])?.folder;
    let mut files = uninstall(root, folder.as_deref())?;
    if folder.is_none() {
        for file in remove_old_setup(root) {
            if !files.iter().any(|known| known.path == file.path) {
                files.push(file);
            }
        }
    }
    print_files(&files);
    if files.is_empty() {
        print("Nothing to remove.");
    }
    if let Some(file) = find_old_user_wide_file().filter(|_| folder.is_none()) {
        print(format!(
            "{} has a codemap entry from `agents init`. It counts for all your projects, so remove it yourself when no project needs it.",
            file.display()
        ));
    }
    Ok(is_all_done(&files))
}

fn remove_old_setup(root: &Path) -> Vec<AgentFile> {
    let remove = |OldFile { path, state }: OldFile| match state {
        OldState::Removable(change) => match OldFile::remove(root, change) {
            Ok(()) => AgentFile { state: "removed", path: path.to_owned(), note: None },
            Err(Refusal(reason)) => AgentFile::kept(path.to_owned(), reason),
        },
        state => describe_old(path, state),
    };
    find_old_setup(root).into_iter().map(remove).collect()
}
