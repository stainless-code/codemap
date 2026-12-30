//! `codemap query --baselines` and `--drop-baseline`

use std::process::ExitCode;

use codemap_answers::errors;
use codemap_db::rusqlite::{self, Connection};
use codemap_index::check_database;
use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_query::{DroppedBaseline, drop_baseline, list_baselines};
use codemap_text::js;

use crate::Project;
use crate::output::{fail, has_colors, print};

pub(super) fn list(project: &Project, is_json: bool) -> ExitCode {
    let baselines = match with_index(project, list_baselines) {
        Ok(baselines) => baselines,
        Err(refusal) => return fail(refusal, is_json),
    };
    match baselines {
        baselines if is_json => print(baselines.to_json()),
        baselines if baselines.rows.is_empty() => print("(no baselines)"),
        baselines => print(baselines.to_table(has_colors())),
    }
    ExitCode::SUCCESS
}

pub(super) fn drop(project: &Project, name: &str, is_json: bool) -> ExitCode {
    match with_index(project, |db| drop_baseline(db, name)) {
        Err(refusal) => return fail(refusal, is_json),
        Ok(false) => {
            let reason = format!(
                "codemap: no baseline named \"{name}\". Use --baselines to list saved baselines."
            );
            return fail(reason, is_json);
        }
        Ok(true) if is_json => print(js::stringify(&DroppedBaseline { dropped: name })),
        Ok(true) => print(format!("Dropped baseline: {name}")),
    }
    ExitCode::SUCCESS
}

/// The index as it is. Baselines don't depend on the files.
fn with_index<T>(
    project: &Project,
    ask: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> Result<T, Refusal> {
    let config = project.config(&Overrides::default())?;
    if !config.database.exists() {
        return Err(Refusal("There is no index. Run `codemap --full`.".to_owned()));
    }
    check_database(&config).map_err(|problem| Refusal(problem.to_string()))?;
    codemap_db::open(&config.database)
        .and_then(|db| ask(&db))
        .map_err(|error| Refusal(errors::message(&error)))
}
