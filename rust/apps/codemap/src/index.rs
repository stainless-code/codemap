use std::process::ExitCode;

use codemap_index::{Line, run_full};
use codemap_project::Refusal;

use crate::output::{note, print};
use crate::{Project, args};

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let overrides = args::read_index_options(&project.args.rest)?;
    let config = project.config(&overrides)?;
    let mut report = |line| match line {
        Line::Result(line) => print(line),
        Line::Note(line) => note(line),
    };
    run_full(&config, &mut report).map_err(|problem| Refusal(problem.to_string()))?;
    Ok(ExitCode::SUCCESS)
}
