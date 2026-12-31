//! `Store.save` as a question.

use std::sync::LazyLock;

use regex::Regex;
use rusqlite::Connection;

use crate::place::Place;
use crate::sql::{has_rows, rows};
use crate::words::count;

static MEMBER_NAME: LazyLock<Regex> = LazyLock::new(|| {
    let name = r"^([\p{ID_Continue}$]+)(\.#?|#)([\p{ID_Continue}$]+)$";
    Regex::new(name).expect("a valid pattern")
});

const HOLDERS_NAMED: usize = 3;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct MemberName<'a> {
    pub(crate) holder: &'a str,
    pub(crate) name: &'a str,
    /// `Store.#save`. `Store#save` is how some write a member of any kind.
    pub(crate) asks_private: bool,
}

pub(crate) fn split_member_name(asked: &str) -> Option<MemberName<'_>> {
    let (_, [holder, mark, name]) = MEMBER_NAME.captures(asked)?.extract();
    Some(MemberName { holder, name, asks_private: mark == ".#" })
}

struct Holder {
    place: Place,
    is_class: bool,
    /// Its file has something with the name of the member.
    has_namesake: bool,
    bases: Option<String>,
}

const HOLDERS: &str = "SELECT file_path, line_start, kind IN ('class', 'interface'), EXISTS (
    SELECT 1 FROM symbols m WHERE m.name = ? AND m.file_path = s.file_path
  ), (
    SELECT GROUP_CONCAT(h.base_simple_name, ', ') FROM type_heritage h
    WHERE h.child_name = s.name AND h.child_file_path = s.file_path
  )
  FROM symbols s WHERE name = ? AND kind != 'param'
  ORDER BY file_path, line_start";

/// The enums with that name, and whether they have the member.
const ENUMS: &str = "SELECT s.id, file_path, line_start, EXISTS (
    SELECT 1 FROM json_each(members) member WHERE member.value ->> 'name' = ?1
  )
  FROM symbols s WHERE name = ?2 AND kind = 'enum' ORDER BY file_path, line_start";

pub(crate) struct FoundEnum {
    pub(crate) id: i64,
    pub(crate) place: Place,
    pub(crate) has_member: bool,
}

pub(crate) fn find_enums(
    db: &Connection,
    holder: &str,
    member: &str,
) -> rusqlite::Result<Vec<FoundEnum>> {
    rows(db, ENUMS, [member, holder], |row| {
        Ok(FoundEnum { id: row.get(0)?, place: Place::read(row, 1)?, has_member: row.get(3)? })
    })
}

/// An enum member has no symbol of its own.
fn why_no_enum_member(
    db: &Connection,
    holder: &str,
    name: &str,
) -> rusqlite::Result<Option<String>> {
    let enums = find_enums(db, holder, name)?;
    if let Some(found) = enums.iter().find(|found| found.has_member) {
        return Ok(Some(format!(
            "`{holder}.{name}` is a member of the enum in {}, which has no callers. `impact {holder}.{name}` lists where code reads it.",
            found.place
        )));
    }
    Ok(enums
        .first()
        .map(|found| format!("The enum `{holder}` in {} has no member `{name}`.", found.place)))
}

/// Why `Store.save` isn't found, although there is a `Store`.
pub(crate) fn why_no_member(db: &Connection, asked: &str) -> rusqlite::Result<Option<String>> {
    let Some(MemberName { holder, name, .. }) = split_member_name(asked) else {
        return Ok(None);
    };
    if has_rows(db, "SELECT 1 FROM symbols WHERE name = ? AND parent_name = ?", [name, holder])? {
        return Ok(None);
    }
    if let Some(answer) = why_no_enum_member(db, holder, name)? {
        return Ok(Some(answer));
    }
    let holders = rows(db, HOLDERS, [name, holder], |row| {
        Ok(Holder {
            place: Place::read(row, 0)?,
            is_class: row.get(2)?,
            has_namesake: row.get(3)?,
            bases: row.get(4)?,
        })
    })?;
    let classes: Vec<_> = holders.iter().filter(|found| found.is_class).collect();
    if classes.is_empty() {
        let object = holders.iter().find(|found| found.has_namesake);
        return Ok(object.map(|object| {
            let file = &object.place.file_path;
            format!("Codemap knows the members of classes, not those of `{holder}`. {file} defines a `{name}`: ask for `{name}` alone.")
        }));
    }
    let places: Vec<_> =
        classes.iter().take(HOLDERS_NAMED).map(|class| class.place.to_string()).collect();
    let more = match classes.len().saturating_sub(HOLDERS_NAMED) {
        0 => String::new(),
        more => format!(" and {}", count(more, "more place")),
    };
    let bases = classes.iter().find_map(|class| class.bases.as_ref());
    let look = bases.filter(|bases| !bases.is_empty()).map_or_else(String::new, |bases| {
        format!(" Look in what it extends or implements: {bases}.")
    });
    let places = places.join(", ");
    Ok(Some(format!("`{holder}` has no member `{name}` of its own ({places}{more}).{look}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_member_can_be_written_in_three_ways() {
        let member = |asks_private| Some(MemberName { holder: "$A", name: "ä", asks_private });
        assert_eq!(split_member_name("$A.ä"), member(false));
        assert_eq!(split_member_name("$A#ä"), member(false));
        assert_eq!(split_member_name("$A.#ä"), member(true));
        for other in ["save", "a.b.c", ".a", "a.", "a b.c"] {
            assert_eq!(split_member_name(other), None, "{other}");
        }
    }
}
