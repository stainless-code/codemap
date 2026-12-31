//! `impact` for what is in a language at level 1.

use codemap_db::unfollowed::{FileCounts, language_of};
use codemap_project::Config;
use rusqlite::Connection;

use super::groups::{DirectRows, Group};
use super::{
    Impact, ImpactQuestion, count_folders, describe_cut, nearest_rows, sort_nearest_first,
};
use super::{notes, summarize, with_code};
use crate::Problem;
use crate::test_files::find_test_files;
use crate::walk::{
    Among, Backend, Directions, Kind, Target, Termination, WalkedImpact, WalkedNode,
    find_unfollowed, resolve_target_among, walk_by_name,
};
use crate::words::{by_count, count, with_commas};

/// Nothing for a target that the walk can follow.
pub(super) fn answer(
    db: &Connection,
    project: Option<&Config>,
    question: &ImpactQuestion,
) -> Result<Option<Impact>, Problem> {
    if let Some(language) = language_of(db, question.target)? {
        return Err(Problem::Refused(format!(
            "Codemap doesn't know what imports {file} and what it imports: it reads what is in a {language} file, but doesn't follow its imports yet. The table `imports` has them as they are written.",
            file = question.target
        )));
    }
    let Some(target) = find_unfollowed(db, question.target, question.in_path)? else {
        return Ok(None);
    };
    let language = language_of(db, &target.matched_in[0])?.unwrap_or_default();
    let mut rows = walk_by_name(db, &target, question.direction)?;
    let walk = WalkedImpact {
        warning: None,
        direction: question.direction,
        via: &[Backend::Calls],
        depth_limit: 1,
        matches: Vec::new(),
        max_depth_reached: u32::from(!rows.is_empty()),
        terminated_by: Termination::NotEverythingChecked,
        skipped_backends: None,
        base_members: Vec::new(),
        target,
    };
    let summary = summarize(&walk, &rows, &[], false, walk.terminated_by);
    let tests = find_test_files(db, rows.iter().map(|row| &*row.file_path))?;
    sort_nearest_first(&mut rows, &walk.target, &tests);
    let limit = question.limit.unwrap_or(super::DEFAULT_SHOWN);
    let shown: Vec<&WalkedNode> =
        if question.is_summary { Vec::new() } else { nearest_rows(&rows, limit) };
    let (matches, left_out) = with_code(db, project, &shown)?;
    let direct = DirectRows::among(&rows);
    let mut answer = describe(&walk.target, language, question.direction, &direct);
    if !question.is_summary && shown.len() < rows.len() {
        let cut = describe_cut(shown.len(), rows.len(), Termination::Exhausted);
        answer = format!("{answer} {cut}");
    }
    let (folders, more_folders) = count_folders(&direct);
    let mut found: Vec<String> =
        question.index_warning.map(notes::outdated_index_note).into_iter().collect();
    found.push(format!(
        "Codemap doesn't follow imports and names in {language} files yet. It can't tell which of several functions with one name a call means, and doesn't see uses without a call or under another name. To find all places with the name: `codemap search -w \"{}\"`.",
        walk.target.name
    ));
    found.extend(notes::left_out_code_notes(&left_out));
    Ok(Some(Impact {
        answer,
        warning: None,
        note: Some(found.join(" ")),
        folders,
        more_folders,
        target: walk.target,
        direction: walk.direction,
        via: walk.via,
        depth_limit: walk.depth_limit,
        skipped_backends: Vec::new(),
        base_members: Vec::new(),
        matches,
        summary,
        possible_calls: None,
        not_checked: None,
        still_named: None,
    }))
}

fn describe(target: &Target, language: &str, direction: Directions, direct: &DirectRows) -> String {
    let name = &target.name;
    let mut said = Vec::new();
    if direction != Directions::Down {
        let callers = direct.of(Group::ByName).len();
        said.push(if callers == 0 {
            format!(
                "Codemap can't tell who uses the {language} symbol `{name}`, and no call in a {language} file has this name."
            )
        } else {
            format!(
                "Codemap can't tell for sure who calls the {language} symbol `{name}`. {} {} something with this name (`by_name`).",
                count(callers, "caller"),
                by_count(callers, "calls", "call")
            )
        });
        let children = direct.of(Group::Subtypes).len();
        if children > 0 {
            said.push(format!(
                "{} {} a base class with this name.",
                with_commas(children),
                by_count(children, "class has", "classes have")
            ));
        }
    }
    if direction != Directions::Up {
        let callees = direct.of(Group::Callees).len();
        said.push(match callees {
            0 => "It calls nothing.".to_owned(),
            _ => format!(
                "It calls {} (`by_name`).",
                by_count(callees, "1 function", &count(callees, "function"))
            ),
        });
    }
    said.join(" ")
}

/// Other definitions of the name, which the answer isn't about.
pub(super) fn namesakes_note(
    db: &Connection,
    target: &Target,
    question: &ImpactQuestion,
) -> rusqlite::Result<Option<String>> {
    if target.kind == Kind::File || question.in_path.is_some() {
        return Ok(None);
    }
    let others = resolve_target_among(db, question.target, Among::Unfollowed)?.matched_in;
    let Some(files) = FileCounts::unfollowed_among(db, others.iter().map(String::as_str))? else {
        return Ok(None);
    };
    Ok(Some(format!(
        "{files} {} `{}` too, first {}. This answer leaves out who calls that one, `--in {}` lists it by name.",
        by_count(files.files(), "defines", "define"),
        target.name,
        others[0],
        others[0]
    )))
}
