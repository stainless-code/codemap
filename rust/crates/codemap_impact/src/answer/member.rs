//! The answer about a member that is no symbol of its own: `State.Open` of an enum, and
//! `Shape.width` of a `type`.

use codemap_project::Config;
use rusqlite::Connection;

use super::reach::Reach;
use super::{DirectRows, Impact, ImpactQuestion, describe_cut, nearest_rows, notes};
use super::{sort_nearest_first, summarize, with_code};
use crate::Problem;
use crate::left_out::left_out_note;
use crate::possible_calls::NotChecked;
use crate::test_files::find_test_files;
use crate::walk::{Backend, Target, Termination, WalkedImpact, WalkedNode};

pub(super) struct Member {
    pub(super) target: Target,
    pub(super) uses: Vec<WalkedNode>,
    /// There are more uses than anybody read.
    pub(super) is_cut: bool,
    pub(super) not_checked: Option<NotChecked>,
    /// What the list of uses doesn't have.
    pub(super) limits: Vec<String>,
}

pub(super) fn describe(
    db: &Connection,
    project: Option<&Config>,
    question: &ImpactQuestion,
    member: Member,
) -> Result<Impact, Problem> {
    let Member { target, mut uses, is_cut, not_checked, limits } = member;
    let walk = WalkedImpact {
        warning: None,
        target,
        direction: question.direction,
        via: &[Backend::Calls],
        depth_limit: 1,
        matches: Vec::new(),
        max_depth_reached: 0,
        terminated_by: if is_cut {
            Termination::Limit
        } else if not_checked.is_some() {
            Termination::NotEverythingChecked
        } else {
            Termination::Exhausted
        },
        skipped_backends: None,
        base_members: Vec::new(),
    };
    let summary = summarize(&walk, &[], &uses, true, walk.terminated_by);
    let tests = find_test_files(db, uses.iter().map(|row| &*row.file_path))?;
    sort_nearest_first(&mut uses, &walk.target, &tests);
    let limit = question.limit.unwrap_or(super::DEFAULT_SHOWN);
    let shown = if question.is_summary { Vec::new() } else { nearest_rows(&uses, limit) };
    let (matches, left_out) = with_code(db, project, &shown)?;
    let reach = Reach {
        walk: &walk,
        rows: &uses,
        direct: &DirectRows::among(&uses),
        tests: &tests,
        callers: None,
        is_indexed: true,
        is_sure: false,
        not_checked: not_checked.as_ref(),
        no_function: None,
        still_named: None,
        are_uses_cut: is_cut,
    };
    let mut answer = reach.describe();
    if !question.is_summary && shown.len() < uses.len() {
        let cut = describe_cut(shown.len(), uses.len(), walk.terminated_by);
        answer = format!("{answer} {cut}");
    }
    let mut found: Vec<String> =
        question.index_warning.map(notes::outdated_index_note).into_iter().collect();
    if let Some(project) = project {
        found.extend(left_out_note(db, project, "so reads in them are missing")?);
    }
    found.extend(limits);
    let holder = walk.target.member_of.as_deref().unwrap_or_default();
    found.extend(not_checked.as_ref().map(|open| notes::unread_uses_note(holder, open)));
    found.extend(notes::left_out_code_notes(&left_out));
    Ok(Impact {
        answer,
        warning: None,
        note: (!found.is_empty()).then(|| found.join(" ")),
        folders: Vec::new(),
        more_folders: None,
        target: walk.target,
        direction: walk.direction,
        via: walk.via,
        depth_limit: walk.depth_limit,
        skipped_backends: Vec::new(),
        base_members: Vec::new(),
        matches,
        summary,
        possible_calls: None,
        not_checked,
        still_named: None,
    })
}
