use std::process::ExitCode;

use codemap_index::{Line, run_full};
use codemap_project::Refusal;

use crate::Project;
use crate::args::{self, IndexOptions};
use crate::output::{note, print};

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let IndexOptions { overrides, measures } = args::read_index_options(&project.args.rest)?;
    let config = project.config(&overrides)?;
    let mut report = |line| match line {
        Line::Result(line) => print(line),
        Line::Note(line) | Line::Detail(line) => note(line),
    };
    run_full(&config, measures, &mut report).map_err(|problem| Refusal(problem.to_string()))?;
    Ok(ExitCode::SUCCESS)
}
