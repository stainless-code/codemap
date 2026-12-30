//! `--print-plan`: the files that a run would index first, without an index.

use std::process::ExitCode;

use codemap_answers::sql;
use codemap_index::modules;
use codemap_part::{Choice, Files, Note, NoteKind, Question, Reason, choose};
use codemap_project::Refusal;
use codemap_recipes::{Recipe, Values};
use codemap_text::js;
use serde_json::json;

use crate::Project;
use crate::output::{fail, print};

pub(super) fn give(project: &Project, recipe: &Recipe, given: &Values, is_json: bool) -> ExitCode {
    match plan(project, recipe, given, is_json) {
        Ok(plan) => {
            print(plan);
            ExitCode::SUCCESS
        }
        Err(refusal) => fail(refusal, is_json),
    }
}

fn plan(
    project: &Project,
    recipe: &Recipe,
    given: &Values,
    is_json: bool,
) -> Result<String, Refusal> {
    let config = project.config_to_read()?;
    let values = recipe.resolve(given, Some(&config.root)).map_err(Refusal)?;
    let values = values.by_name(recipe.params());
    let Choice { files, notes, .. } = if sql::reads_churn(&recipe.sql) {
        choose(&config, &modules(&config), &Question::All)?
    } else {
        choose(&config, &modules(&config), &Question::of_recipe(recipe, &values))?
    };
    let anchor = recipe.anchor().name();
    if is_json {
        let (mode, files) = match files {
            Files::Only(files) => ("scoped", files),
            Files::All(_) => ("full", Vec::new()),
        };
        return Ok(json!({ "anchor": anchor, "mode": mode, "files": files }).to_string());
    }
    let named = values.iter().map(|(name, value)| match value.as_str() {
        Some(text) => format!("{name}={text}"),
        None => format!("{name}={value}"),
    });
    let params = Some(named.collect::<Vec<_>>().join(", ")).filter(|params| !params.is_empty());
    let mut lines = vec![
        format!("recipe: {}", recipe.id),
        format!("anchor: {anchor}"),
        format!("params: {}", params.as_deref().unwrap_or("(none)")),
    ];
    lines.extend(notes.iter().map(explain));
    match files {
        Files::All(reason) => lines.push(format!("mode: full — {}", reason_of(reason))),
        Files::Only(files) => {
            let s = if files.len() == 1 { "" } else { "s" };
            lines.push(format!("mode: scoped ({} file{s})", files.len()));
            lines.extend(files.iter().map(|file| format!("  {file}")));
        }
    }
    Ok(lines.join("\n"))
}

fn explain(note: &Note) -> String {
    let value = js::stringify(&note.value.as_str().into());
    let about = match note.kind {
        NoteKind::OutsideRoot => "is outside the project root",
        NoteKind::LinkOutside => "is a symlink to a target outside the project root",
        NoteKind::Link => "is a symbolic link or passes through one, and links are skipped",
        NoteKind::Missing => "is not a file in this project",
        NoteKind::Folder => "is a directory, not a file",
        NoteKind::EmptyPrefix => "matches no included file in this project",
    };
    let what = if note.kind == NoteKind::EmptyPrefix { "prefix" } else { "path" };
    format!("note: anchor {what} {value} {about}. It is not planned.")
}

fn reason_of(reason: Reason) -> &'static str {
    match reason {
        Reason::Global => "whole-repo recipe; it needs a complete index, not a scoped one.",
        Reason::NoAnchor => {
            "no anchor value was supplied for this run, so the recipe reads the whole repo and needs a complete index."
        }
        Reason::AnchorsRejected => {
            "every anchor value supplied for this run was dropped (see the notes above), so the recipe reads the whole repo and needs a complete index."
        }
        Reason::UnresolvedImports => {
            "a file imports something that can't be mapped to a file, which may be the deleted one."
        }
        Reason::NeedsIndex => {
            "this recipe also reads files that only the index leads to, such as callers of callers."
        }
        Reason::NotSearchable => {
            "a text search can't find every file with this name: it is `default`, or no plain identifier."
        }
        Reason::TooCommon => {
            "more than a quarter of the files mention this name, so a full index is as fast."
        }
    }
}
