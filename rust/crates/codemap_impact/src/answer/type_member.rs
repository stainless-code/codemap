//! `impact Shape.width` for a `type Shape = { width: number }`, and `impact Shop.total` for a
//! prop of `Shop.vue`. The members of a class or an interface are symbols, these are only in
//! `type_members`.

use codemap_project::Config;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::member::{Member, describe};
use super::{Impact, ImpactQuestion, notes, row_of_use};
use crate::Problem;
use crate::member_name::{MemberName, find_types_with, split_member_name};
use crate::place::Place;
use crate::possible_calls::find_unread_imports;
use crate::properties::{PropertyUse, PropertyUses, Wanted, find_property_uses, find_tags_with};
use crate::sql::{has_rows, rows};
use crate::target_kind::PropertyKind;
use crate::walk::{Directions, Target, defining_files};

const LOADS_OF: &str = "SELECT DISTINCT file_path, line_start FROM dynamic_imports
  WHERE resolved_path = ? AND source_kind = 'literal' ORDER BY 1, 2";

/// Nothing if no `type` and no component has such a member.
pub(super) fn answer(
    db: &Connection,
    project: Option<&Config>,
    question: &ImpactQuestion,
) -> Result<Option<Impact>, Problem> {
    let Some(MemberName { holder, name, asks_private: false }) = split_member_name(question.target)
    else {
        return Ok(None);
    };
    let mut types = find_types_with(db, Some(holder), name)?;
    // `const { total } = defineProps()` is a variable with the name of the prop.
    let is_prop = types.iter().any(|found| found.is_component);
    if is_prop {
        types.retain(|found| found.is_component);
    } else if has_rows(
        db,
        "SELECT 1 FROM symbols WHERE name = ? AND parent_name = ?",
        [name, holder],
    )? {
        return Ok(None);
    }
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
    let most = question.limit.unwrap_or(super::DEFAULT_SHOWN).max(super::WALKED_AT_LEAST);
    let mut limits = Vec::new();
    let (found, not_checked) = if !is_asked {
        (PropertyUses::default(), None)
    } else if is_prop {
        let spreads = find_tags_with(db, &ids, "…spread", most)?;
        let spreads: Vec<_> = spreads.uses.into_iter().map(|one| one.place).collect();
        if let Some(file) = files.first() {
            let loads = rows(db, LOADS_OF, [file], |row| Place::read(row, 0))?;
            limits.push(notes::props_note(name, file, &spreads, &loads));
        }
        (find_tags_with(db, &ids, name, most)?, find_unread_imports(db, holder, &ids)?)
    } else {
        limits.push(notes::object_keys_note(name));
        let wanted = Wanted::OfTypes { types: &ids, name };
        let uses = find_property_uses(db, wanted, most, &FxHashSet::default())?;
        (uses, find_unread_imports(db, holder, &ids)?)
    };
    let kind = if is_prop { PropertyKind::Prop } else { PropertyKind::TypeMember };
    let row =
        |one: PropertyUse| row_of_use(one.place, one.column_start, name.to_owned(), one.by_name);
    let member = Member {
        target: Target::member(kind, holder, name, files),
        is_cut: found.is_cut,
        uses: found.uses.into_iter().map(row).collect(),
        not_checked,
        limits,
    };
    describe(db, project, question, member).map(Some)
}
