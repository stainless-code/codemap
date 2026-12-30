//! `codemap gate`: recipes and SQL whose rows are counted against a limit.

use std::process::ExitCode;

use codemap_changes::gate::{
    Format, GateChanges, GateOutcome, GateResult, Limits, STARTER_HINT, StarterGates, Status,
    init_starters, run_gates,
};
use codemap_commits::Location;
use codemap_db::rusqlite::Connection;
use codemap_index::{Freshness, Need, Opened, has_index};
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, state};
use serde_json::{Value, json};

use crate::Project;
use crate::args::split_flag;
use crate::open::{Said, find_index, open_index_again};
use crate::output::{fail, json, note, print};

const USAGE: &str = include_str!("help/gate.txt");

#[derive(Default)]
#[expect(clippy::struct_excessive_bools, reason = "the options of the command")]
struct Request {
    base: Option<String>,
    format: Option<Format>,
    is_json: bool,
    lists: bool,
    no_update: bool,
    init: bool,
    write: bool,
}

pub(crate) fn run(project: &Project) -> ExitCode {
    let args = &project.args.rest[1..];
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        print(USAGE);
        return ExitCode::SUCCESS;
    }
    let mut request = Request::default();
    let answer = request.read(args).and_then(|()| request.answer(project));
    answer.unwrap_or_else(|refusal| fail(refusal, request.is_json))
}

impl Request {
    /// Reads all options before it says what is wrong with one, because the
    /// refusal has to be JSON for somebody who wants that.
    fn read(&mut self, args: &[String]) -> Result<(), Refusal> {
        let mut problem = None;
        let mut left = args.iter();
        while let Some(arg) = left.next() {
            let (flag, inline) = split_flag(arg);
            let mut value = || inline.or_else(|| left.next().map(String::as_str)).unwrap_or("");
            let refused = match flag {
                "--json" => {
                    self.is_json = true;
                    None
                }
                "--list" => {
                    self.lists = true;
                    None
                }
                "--no-auto-index" => {
                    self.no_update = true;
                    None
                }
                "--init" => {
                    self.init = true;
                    None
                }
                "--write" => {
                    self.write = true;
                    None
                }
                "--base" => self.read_base(value()),
                "--format" => self.read_format(value()),
                flag if flag.starts_with('-') => {
                    Some(format!("unknown option \"{flag}\". See `codemap gate --help`."))
                }
                word => Some(format!("unexpected \"{word}\". See `codemap gate --help`.")),
            };
            problem = problem.or(refused);
        }
        match problem.or_else(|| self.conflict().map(str::to_owned)) {
            Some(problem) => Err(Refusal(format!("codemap gate: {problem}"))),
            None => Ok(()),
        }
    }

    fn read_base(&mut self, name: &str) -> Option<String> {
        if name.trim_ascii().is_empty() || name.starts_with('-') {
            return Some("--base needs a branch, tag or commit.".to_owned());
        }
        self.base = Some(name.to_owned());
        None
    }

    fn read_format(&mut self, name: &str) -> Option<String> {
        self.format = Some(match name {
            "sarif" => Format::Sarif,
            "annotations" => Format::Annotations,
            "markdown" => Format::Markdown,
            "json" => {
                self.is_json = true;
                return None;
            }
            _ => {
                return Some("--format requires json, sarif, annotations, or markdown.".to_owned());
            }
        });
        None
    }

    fn conflict(&self) -> Option<&'static str> {
        let has_format = self.format.is_some();
        if has_format && (self.is_json || self.lists) {
            return Some("--format cannot be combined with --json or --list.");
        }
        if self.write && !self.init {
            return Some("--write needs --init.");
        }
        let has_other = has_format || self.lists || self.no_update || self.base.is_some();
        (self.init && has_other).then_some("--init takes only --write and --json.")
    }

    fn answer(&self, project: &Project) -> Result<ExitCode, Refusal> {
        if self.init {
            return self.init(project);
        }
        let mut warn = |line: &str| note(line);
        let place = project.find_location()?;
        let location = Location {
            root: &place.root,
            state_dir: &place.state_dir,
            config_file: place.config_file.as_deref(),
        };
        let overrides = Overrides::default();
        let (limits, config) = match &self.base {
            None => {
                let config = project.config(&overrides)?;
                (Limits::of_project(&config), config)
            }
            Some(name) => {
                let limits = Limits::of_base(location, name, &mut warn)?;
                let config = limits.config(location, &overrides, &mut warn)?;
                // Not before it is clear that the folder is one to write to.
                state::prepare(&config.state_dir)?;
                (limits, config)
            }
        };
        if self.lists {
            self.list(&limits);
            return Ok(ExitCode::SUCCESS);
        }
        let said = Said::default();
        let result = run_gates(
            &limits,
            &config,
            || self.open(&config, limits.need_churn(), &said),
            &mut warn,
        )?;
        self.print(&result);
        let has_failed = result.status == Status::Fail;
        Ok(if has_failed { ExitCode::FAILURE } else { ExitCode::SUCCESS })
    }

    fn open(&self, config: &Config, churn: bool, said: &Said) -> Result<Connection, Refusal> {
        let need = Need { reader: "codemap gate", churn, no_update: self.no_update };
        if config.auto_index && !self.no_update {
            return open_index_again(config, &need, said);
        }
        if !has_index(&config.database) {
            let mut ways = Vec::new();
            if self.no_update {
                ways.push("drop --no-auto-index");
            }
            if !config.auto_index {
                ways.push("set `autoIndex: true` in config");
            }
            return Err(Refusal(format!(
                "codemap gate: no index at {}; run `codemap --full` or {}.",
                config.database.display(),
                ways.join(" or ")
            )));
        }
        let Opened { db, .. } = find_index(config, &need)?;
        let freshness = Freshness::check(&db, config, need.churn, "gate results")
            .map_err(|error| Refusal(codemap_db::message(&error)))?;
        said.note_all(freshness.notes());
        Ok(db)
    }

    fn init(&self, project: &Project) -> Result<ExitCode, Refusal> {
        let place = project.find_location()?;
        let location = Location {
            root: &place.root,
            state_dir: &place.state_dir,
            config_file: place.config_file.as_deref(),
        };
        let answer = init_starters(location, self.write, &mut |line| note(line))?;
        if self.is_json {
            print(json(&answer));
        } else {
            print(describe(&answer));
        }
        let is_left_out = self.write && !answer.written && !answer.add.is_empty();
        Ok(if is_left_out { ExitCode::FAILURE } else { ExitCode::SUCCESS })
    }

    fn list(&self, limits: &Limits) {
        if self.is_json {
            let gates = limits.gates.iter().map(|gate| match &gate.recipe {
                Some(recipe) => json!({ "name": gate.name, "recipe": recipe }),
                None => json!({ "name": gate.name, "sql": gate.sql }),
            });
            print(gates.collect::<Value>());
        } else if limits.gates.is_empty() {
            print(format!("No gates configured. {STARTER_HINT}"));
        } else {
            for gate in &limits.gates {
                print(match &gate.recipe {
                    Some(recipe) => format!("{}: recipe {recipe}", gate.name),
                    None => format!("{}: SQL {}", gate.name, gate.sql.as_deref().unwrap_or("")),
                });
            }
        }
    }

    fn print(&self, result: &GateResult) {
        if self.format.is_none() {
            result.general_warning.iter().for_each(note);
        }
        if self.is_json || self.format.is_some() {
            result.errors().iter().for_each(note);
        }
        if let Some(format) = self.format {
            let text = result.to_format(format);
            // Without a comment, GitHub should see nothing at all.
            if !text.is_empty() {
                print(text);
            }
        } else if self.is_json {
            print(json(result));
        } else {
            print_text(result);
        }
    }
}

fn print_text(result: &GateResult) {
    print(format!("Gates: {}", result.status.name()));
    for gate in &result.gates {
        let level = gate.level().name();
        match gate {
            GateOutcome::Broken(gate) => {
                print(format!("fail  {} ({level})  can't run: {}", gate.name, gate.error));
            }
            GateOutcome::Counted(gate) => {
                let status = gate.status.name();
                print(format!("{status}  {} ({level})  {}", gate.name, gate.describe_count()));
                let message = gate.message.iter().filter(|_| gate.status == Status::Fail);
                for line in gate.notes().iter().chain(message) {
                    print(format!("  {line}"));
                }
            }
        }
    }
    result.changes.iter().flat_map(GateChanges::describe).for_each(print);
}

fn describe(answer: &StarterGates) -> String {
    let StarterGates { config_file, can_write, written, add, skipped } = answer;
    let file = config_file.display();
    let reasons: Vec<String> =
        skipped.iter().map(|gate| format!("Skipped \"{}\": {}.", gate.name, gate.reason)).collect();
    if add.is_empty() {
        let mut lines = vec![format!("Nothing to add to {file}.")];
        lines.extend(reasons);
        return lines.join("\n");
    }
    let list = add.iter().map(|starter| {
        let gate = &starter.gate;
        let recipe = gate.recipe.as_deref().unwrap_or_default();
        format!("  {} ({}, {recipe})\n    {}", gate.name, gate.level.name(), starter.asks)
    });
    let title = if *written { "Added to" } else { "Gates to start with, for" };
    let mut parts = vec![format!("{title} {file}:"), list.collect::<Vec<_>>().join("\n")];
    if !written {
        let gates: Vec<_> = add.iter().map(|starter| &starter.gate).collect();
        parts.push(codemap_project::jsonc::pretty(&json!({ "gates": gates }), "  "));
    }
    if !reasons.is_empty() {
        parts.push(reasons.join("\n"));
    }
    parts.push(if *written {
        "Change or delete any of them there. `codemap gate --base origin/main` tries them; they count once the file is on the base branch.".to_owned()
    } else if *can_write {
        "Nothing is written yet. `codemap gate --init --write` adds them.".to_owned()
    } else {
        format!("{file} is code, so Codemap doesn't change it. Add the gates to the `gates` of the object that it exports.")
    });
    parts.join("\n\n")
}
