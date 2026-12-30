//! `codemap skill` and `codemap rule`: the texts for agents.

use std::path::Path;
use std::process::ExitCode;

use codemap_agents::{Skill, rule};
use codemap_project::Refusal;
use codemap_recipes::Catalog;

use crate::output::{note, print, print_text};

const SKILL_USAGE: &str = "Usage: codemap skill [<topic> | --full]

Prints the codemap skill bundled with the installed codemap package
(source: templates/agent-content/skill/*.md assembled). The skill file
that `codemap agents install` writes sends agents here, so they always
get the text of the installed version.

With no arguments, prints the topic index: one line per topic with when
to reach for it and how to fetch it.

  codemap skill <topic>   Print one topic (the index lists valid names)
  codemap skill --full    Print the complete document

Examples:
  codemap skill
  codemap skill overview
  codemap skill --full
";

const RULE_USAGE: &str = "Usage: codemap rule

Prints the full rule markdown bundled with the installed codemap
package (source: templates/agent-content/rule/*.md (assembled)).

Examples:
  codemap rule
  codemap rule > .agents/rules/codemap.full.md
";

/// The catalogue has the recipes of the project too.
pub(crate) fn run_skill(args: &[String], state_dir: &Path) -> Result<ExitCode, Refusal> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let skill = Skill::default();
    let catalog = || {
        let catalog = Catalog::load(state_dir);
        catalog.notes(None).iter().for_each(note);
        catalog
    };
    match args[..] {
        [] => print_text(skill.index()),
        ["--full"] => print_text(skill.full(&catalog())),
        ["--help" | "-h"] => print(SKILL_USAGE),
        [first, "--help" | "-h", ..] if first == "--full" || !first.starts_with('-') => {
            print(SKILL_USAGE);
        }
        [first, ..] if !first.starts_with('-') => match (skill.topic(first), &args[1..]) {
            (Some(topic), []) => print_text(topic.text(&catalog())),
            (Some(_), rest) => return Err(too_many("skill", rest)),
            (None, _) => {
                let ids: Vec<&str> = skill.topics.iter().map(|topic| topic.id).collect();
                return Err(Refusal(format!(
                    "codemap skill: unknown topic \"{first}\". Valid topics: {}. Run `codemap skill` for the topic index.",
                    ids.join(", ")
                )));
            }
        },
        _ => return Err(too_many("skill", &args)),
    }
    Ok(ExitCode::SUCCESS)
}

pub(crate) fn run_rule(args: &[String]) -> Result<ExitCode, Refusal> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args[..] {
        [] => print_text(rule()),
        ["--help" | "-h"] => print(RULE_USAGE),
        _ => return Err(too_many("rule", &args)),
    }
    Ok(ExitCode::SUCCESS)
}

fn too_many(command: &str, args: &[&str]) -> Refusal {
    let is_known =
        |arg: &&&str| matches!(**arg, "--help" | "-h") || (command == "skill" && **arg == "--full");
    let what = match args.iter().find(|arg| !is_known(arg)) {
        Some(arg) => format!("unexpected argument \"{arg}\""),
        None => "unexpected extra arguments".to_owned(),
    };
    Refusal(format!("codemap {command}: {what}. Run `codemap {command} --help` for usage."))
}
