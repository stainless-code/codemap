//! `impact State.Open`: where code reads a member of an enum by its name.

use codemap_project::Config;
use rusqlite::Connection;

use super::member::{Member, describe};
use super::{Impact, ImpactQuestion, row_of_use};
use crate::Problem;
use crate::member_name::{MemberName, find_enums, split_member_name};
use crate::place::Place;
use crate::possible_calls::find_unread_imports;
use crate::sql::{has_rows, json, rows};
use crate::target_kind::PropertyKind;
use crate::walk::{Directions, Target, defining_files};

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
    let uses = if is_asked {
        let read = |row: &rusqlite::Row| {
            Ok(row_of_use(Place::read(row, 0)?, row.get(2)?, name.to_owned(), false))
        };
        rows(db, READS, [json(&ids), name.to_owned()], read)?
    } else {
        Vec::new()
    };
    let limits = is_asked.then(|| {
        format!(
            "Only reads by name are listed. `Object.values({holder})`, `{holder}[key]`, or a number or text from outside can stand for it too: `impact {holder}` counts all uses of the enum."
        )
    });
    let member = Member {
        target: Target::member(PropertyKind::EnumMember, holder, name, files),
        uses,
        is_cut: false,
        not_checked,
        limits: limits.into_iter().collect(),
    };
    describe(db, project, question, member).map(Some)
}
