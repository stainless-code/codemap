//! What speaks against it that nobody uses a member of a class, for a change that takes it
//! away. The rules are those of `impact`.

use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::answer::{go, python};
use crate::place::Place;
use crate::possible_calls::{Outsider, find_outside_of_class};
use crate::properties::{Wanted, find_property_uses};
use crate::sql::{has_rows, json};

/// `x.save`, where codemap knows of no other member that it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemberUse {
    pub place: Place,
    /// Only the name fits.
    pub by_name: bool,
}

/// Calls that lead to another member are none of this one. A join with `calls` instead
/// would read all of them for each line.
const IS_OPEN: &str = r#"
    SELECT 1 FROM "references" r
    WHERE r.file_path = ?1 AND r.line_start = ?2 AND r.name = ?3
      AND (r.kind = 'member' OR r.is_shorthand = 1)
      AND (r.is_write = 0 OR ?5)
      AND NOT EXISTS (
        SELECT 1 FROM bindings b
        WHERE b.reference_id = r.id AND b.resolved_symbol_id IS NOT NULL
          AND b.resolved_symbol_id NOT IN (SELECT value FROM json_each(?4)))
      AND NOT EXISTS (
        SELECT 1 FROM calls c
        WHERE c.file_path = r.file_path AND c.line_start = r.line_start
          AND c.column_start = r.column_start
          AND (c.callee_resolution_kind = 'library' OR c.callee_symbol_id IS NOT NULL
            AND c.callee_symbol_id NOT IN (SELECT value FROM json_each(?4))))"#;

/// At most `limit`, and whether there are more. `ids` are the symbols of one member.
pub fn find_member_uses(
    db: &Connection,
    ids: &[i64],
    name: &str,
    is_setter: bool,
    limit: usize,
) -> rusqlite::Result<(Vec<MemberUse>, bool)> {
    let found = find_property_uses(db, Wanted::Ids(ids), limit, &FxHashSet::default())?;
    let own = json(ids);
    let mut uses = Vec::new();
    for one in found.uses {
        let Place { file_path, line_start } = &one.place;
        if has_rows(db, IS_OPEN, (file_path, line_start, name, &own, is_setter))? {
            uses.push(MemberUse { place: one.place, by_name: one.by_name });
        }
    }
    Ok((uses, found.is_cut))
}

/// What runs a member of a class of Python, or a method of Go, although no code of the project names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RunBy {
    /// `len(thing)` calls `__len__`.
    Language,
    /// A name such as `__rich_repr__` is for others to ask for.
    Convention,
    Decorator(String),
    ClassDecorator(String),
    /// A class above, whose code isn't in the project.
    BaseClass(String),
    /// `fmt.Stringer` has the method too, and code of Go calls it.
    Interface(String),
}

pub fn who_runs_member(db: &Connection, ids: &[i64]) -> rusqlite::Result<Option<RunBy>> {
    if let Some(by) = python::run_by(db, ids)? {
        return Ok(Some(by));
    }
    if let Some((_, interface)) = go::interface_of(db, ids)? {
        return Ok(Some(RunBy::Interface(interface)));
    }
    Ok(find_outside_of_class(db, ids)?.map(|(by, who)| match by {
        Outsider::ClassDecorator => RunBy::ClassDecorator(who),
        _ => RunBy::BaseClass(who),
    }))
}
