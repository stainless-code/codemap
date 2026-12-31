//! `impact Shape.width` for a `type Shape = { width: number }`. The members of a class or an
//! interface are symbols, these are only in `type_members`.

use codemap_project::Config;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::member::{Member, describe};
use super::{Impact, ImpactQuestion, notes, row_of_use};
use crate::Problem;
use crate::member_name::{MemberName, find_types_with, split_member_name};
use crate::possible_calls::find_unread_imports;
use crate::properties::{PropertyUse, PropertyUses, Wanted, find_property_uses};
use crate::sql::has_rows;
use crate::target_kind::PropertyKind;
use crate::walk::{Directions, Target, defining_files};

/// Nothing if no `type` has such a member.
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
    let mut types = find_types_with(db, Some(holder), name)?;
    if types.is_empty() {
        return Ok(None);
    }
    if let Some(path) = question.in_path
        && let Some(files) = defining_files(db, project, holder, path)?
    {
        types.retain(|found| files.contains(&found.place.file_path));
    }
    let mut files: Vec<_> = types.iter().map(|found| found.place.file_path.clone()).collect();
    files.dedup();
    let ids: Vec<_> = types.iter().map(|found| found.id).collect();
    let is_asked = question.direction != Directions::Down;
    let (found, not_checked) = if is_asked {
        let most = question.limit.unwrap_or(super::DEFAULT_SHOWN).max(super::WALKED_AT_LEAST);
        let wanted = Wanted::OfTypes { types: &ids, name };
        let uses = find_property_uses(db, wanted, most, &FxHashSet::default())?;
        (uses, find_unread_imports(db, holder, &ids)?)
    } else {
        (PropertyUses::default(), None)
    };
    let row =
        |one: PropertyUse| row_of_use(one.place, one.column_start, name.to_owned(), one.by_name);
    let member = Member {
        target: Target::member(PropertyKind::TypeMember, holder, name, files),
        is_cut: found.is_cut,
        uses: found.uses.into_iter().map(row).collect(),
        not_checked,
        limits: is_asked.then(|| notes::object_keys_note(name)).into_iter().collect(),
    };
    describe(db, project, question, member).map(Some)
}
