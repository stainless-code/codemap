//! `codemap query`: SQL and recipes on the index, which they can only read.

mod answer;
#[expect(dead_code, reason = "some options are only checked so far")]
mod args;
mod baselines;
mod ephemeral;
mod plan;

use std::process::ExitCode;

use codemap_project::{Refusal, TypedPaths};
use codemap_recipes::{Catalog, read_typed};

use crate::Project;
use crate::args::refusal;
use crate::output::{fail, note, print};
use args::Asked;

const HELP: &str = include_str!("help.txt").trim_ascii_end();

pub(crate) fn run(project: &Project) -> ExitCode {
    let rest = &project.args.rest[1..];
    let catalog = Catalog::load(&project.state_dir());
    let asked = match args::read(rest, &catalog) {
        Ok(asked) => asked,
        Err(refusal) => return fail(refusal, args::wants_json(rest)),
    };
    match asked {
        Asked::Help => print(HELP),
        Asked::Run(mut run) => {
            read_typed(&mut run.params, &TypedPaths::new(&project.root));
            if let Some(recipe) = &run.recipe {
                catalog.notes(Some(&recipe.id)).iter().for_each(note);
            }
            return answer::give(project, &run);
        }
        Asked::PrintSql { recipe, measures: false, .. } => {
            catalog.notes(Some(&recipe.id)).iter().for_each(note);
            print(recipe.sql);
        }
        Asked::PrintSql { .. } => return fail(not_yet("--position"), false),
        Asked::PrintPlan { recipe, mut params, is_json } => {
            read_typed(&mut params, &TypedPaths::new(&project.root));
            catalog.notes(Some(&recipe.id)).iter().for_each(note);
            return plan::give(project, &recipe, &params, is_json);
        }
        Asked::Baselines { is_json } => return baselines::list(project, is_json),
        Asked::DropBaseline { name, is_json } => return baselines::drop(project, &name, is_json),
    }
    ExitCode::SUCCESS
}

fn not_yet(option: &str) -> Refusal {
    refusal(&format!("this version doesn't have {option} yet. Run codemap query --help for usage."))
}
