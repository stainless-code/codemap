//! `--print-plan`: which files a run of a recipe needs. It runs nothing.

use std::process::ExitCode;

use codemap_plan::Plan;
use codemap_project::TypedPaths;
use codemap_recipes::{Recipe, Values, read_typed};
use codemap_text::js;

use crate::Project;
use crate::output::{fail, print};

pub(super) fn print_plan(
    project: &Project,
    recipe: &Recipe,
    mut params: Values,
    is_json: bool,
) -> ExitCode {
    let told = |problem: String| format!("codemap query --print-plan: {problem}");
    let config = match project.config_to_read() {
        Ok(config) => config,
        Err(refusal) => return fail(told(refusal.0), is_json),
    };
    read_typed(&mut params, &TypedPaths::new(&project.root));
    let values = match recipe.resolve(&params, Some(&config.root)) {
        Ok(values) => values,
        Err(reason) => return fail(reason, is_json),
    };
    match Plan::make(&config, recipe, &values) {
        Ok(plan) if is_json => print(js::stringify(&plan.answer())),
        Ok(plan) => print(plan),
        Err(problem) => return fail(told(problem.to_string()), is_json),
    }
    ExitCode::SUCCESS
}
