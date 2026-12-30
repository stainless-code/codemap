//! `--print-plan`: the files that a run would index first, without an index.

use std::process::ExitCode;

use codemap_answers::sql;
use codemap_index::{has_index, modules};
use codemap_part::{Choice, Files, Note, NoteKind, Question, Reason, choose};
use codemap_project::Refusal;
use codemap_recipes::{Anchor, Plan, Recipe, Scope, Values};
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
        Files::All(reason) => {
            lines.push(format!("mode: full — {}", reason_of(reason, recipe.plan.as_ref())));
        }
        Files::Only(files) => {
            let s = if files.len() == 1 { "" } else { "s" };
            lines.push(format!("mode: scoped ({} file{s})", files.len()));
            let from = if recipe.anchor() == Anchor::Symbol {
                "the files came from a text search for the name."
            } else {
                "imports and importers were resolved from the files on disk."
            };
            lines.push(if has_index(&config.database) {
                format!("note: {from}")
            } else {
                format!("note: no index at the configured database path — {from}")
            });
            if files.is_empty() {
                lines.push(
                    "note: no file matched the anchor value, so a scoped index would need nothing."
                        .to_owned(),
                );
            }
            lines.extend(files.iter().map(|file| format!("  {file}")));
        }
    }
    Ok(lines.join("\n"))
}

fn explain(note: &Note) -> String {
    let value = js::stringify(&note.value.as_str().into());
    let about = match note.kind {
        NoteKind::OutsideRoot => {
            "path {} is outside the project root — it is not read and not planned."
        }
        NoteKind::LinkOutside => {
            "path {} is a symlink to a target outside the project root — it is not read and not planned."
        }
        NoteKind::Link => {
            "path {} is a symbolic link or passes through one — links are skipped and it is not read or planned."
        }
        NoteKind::Missing => "path {} is not a file in this project — it is not planned.",
        NoteKind::Folder => {
            "path {} is a directory, not a file — this anchor names exact files, so it is not planned."
        }
        NoteKind::EmptyPrefix => {
            "prefix {} matches no included file in this project — it is not planned."
        }
    };
    format!("note: anchor {}", about.replacen("{}", &value, 1))
}

fn reason_of(reason: Reason, plan: Option<&Plan>) -> &'static str {
    match reason {
        Reason::Global => "whole-repo recipe; it needs a complete index, not a scoped one.",
        Reason::NoAnchor => {
            "no anchor value was supplied for this run, so the recipe reads the whole repo and needs a complete index."
        }
        Reason::AnchorsRejected => {
            "every anchor value supplied for this run was dropped (see the notes above), so the recipe reads the whole repo and needs a complete index."
        }
        Reason::UnresolvedImports => {
            "an importer of a deleted file uses a specifier no project mapping expands, so a scoped index could miss it; this run needs a complete index."
        }
        Reason::NeedsIndex if plan.is_some_and(|plan| plan.scope != Scope::Neighbours) => {
            "this recipe walks a graph past the anchor's one hop, which only a complete index has."
        }
        Reason::NeedsIndex => {
            "this recipe also reads files that don't have the name in them, so this run needs a complete index."
        }
        Reason::NotSearchable => {
            "a text search cannot find every file that can hold this name (`default`, or a name that is not a plain identifier), so this run needs a complete index."
        }
        Reason::TooCommon => {
            "more than a quarter of the repo's files mention this name, so a full index is as fast as a scoped one."
        }
    }
}
