//! `impact State.Open`: where code reads a member of an enum by its name.

use codemap_project::Config;
use rusqlite::Connection;

use super::reach::Reach;
use super::{DirectRows, Impact, ImpactQuestion, describe_cut, nearest_rows, notes, row_of_use};
use super::{sort_nearest_first, summarize, with_code};
use crate::Problem;
use crate::left_out::left_out_note;
use crate::member_name::{MemberName, find_enums, split_member_name};
use crate::place::Place;
use crate::possible_calls::find_unread_imports;
use crate::sql::{has_rows, json, rows};
use crate::test_files::find_test_files;
use crate::walk::{Backend, Directions, Target, Termination, WalkedImpact, defining_files};

/// `State.Open`, `State["Open"]`, and the same in types.
const READS: &str = r#"SELECT r.file_path, r.line_start, MIN(m.column_start)
  FROM json_each(?1) target
  CROSS JOIN bindings b ON b.resolved_symbol_id = target.value
  CROSS JOIN "references" r ON r.id = b.reference_id
  CROSS JOIN "references" m ON m.file_path = r.file_path AND m.line_start = r.line_start
    AND m.kind = 'member' AND m.column_start IN (r.column_end + 1, r.column_end + 2)
    AND m.name = ?2
  GROUP BY r.file_path, r.line_start"#;

/// Nothing if no enum has such a member.
pub(super) fn answer(
    db: &Connection,
    project: Option<&Config>,
    question: &ImpactQuestion,
) -> Result<Option<Impact>, Problem> {
    let Some(MemberName { holder, name, asks_private: false }) = split_member_name(question.target)
    else {
        return Ok(None);
    };
    if has_rows(db, "SELECT 1 FROM symbols WHERE name = ? AND parent_name = ?", [name, holder])? {
        return Ok(None);
    }
    let mut enums = find_enums(db, holder, name)?;
    enums.retain(|found| found.has_member);
    if enums.is_empty() {
        return Ok(None);
    }
    if let Some(path) = question.in_path
        && let Some(files) = defining_files(db, project, holder, path)?
    {
        enums.retain(|found| files.contains(&found.place.file_path));
    }
    let mut files: Vec<_> = enums.iter().map(|found| found.place.file_path.clone()).collect();
    files.dedup();
    let ids: Vec<_> = enums.iter().map(|found| found.id).collect();
    let is_asked = question.direction != Directions::Down;
    let not_checked = if is_asked { find_unread_imports(db, holder, &ids)? } else { None };
    let mut uses = if is_asked {
        let read = |row: &rusqlite::Row| {
            Ok(row_of_use(Place::read(row, 0)?, row.get(2)?, name.to_owned(), false))
        };
        rows(db, READS, [json(&ids), name.to_owned()], read)?
    } else {
        Vec::new()
    };
    let walk = WalkedImpact {
        warning: None,
        target: Target::enum_member(holder, name, files),
        direction: question.direction,
        via: &[Backend::Calls],
        depth_limit: 1,
        matches: Vec::new(),
        max_depth_reached: 0,
        terminated_by: if not_checked.is_some() {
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
        labels: &[],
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
        are_uses_cut: false,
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
    if is_asked {
        found.push(format!(
            "Only reads by name are listed. `Object.values({holder})`, `{holder}[key]`, or a number or text from outside can stand for it too: `impact {holder}` counts all uses of the enum."
        ));
    }
    found.extend(not_checked.as_ref().map(|open| notes::unread_uses_note(holder, open)));
    found.extend(notes::left_out_code_notes(&left_out));
    Ok(Some(Impact {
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
    }))
}
