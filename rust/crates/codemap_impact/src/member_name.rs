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
const READS_NAMED: usize = 10;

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

/// The enums with that name, whether they have the member, and where code reads
/// it by name: `State.Open`, `State["Open"]`.
const ENUMS: &str = r#"SELECT file_path, line_start, EXISTS (
    SELECT 1 FROM json_each(members) member WHERE member.value ->> 'name' = ?1
  )
  FROM symbols WHERE name = ?2 AND kind = 'enum' ORDER BY 3 DESC, file_path, line_start"#;

const READS_OF_ENUM_MEMBER: &str = r#"SELECT DISTINCT r.file_path, r.line_start
  FROM symbols s
  JOIN bindings b ON b.resolved_symbol_id = s.id
  JOIN "references" r ON r.id = b.reference_id
  JOIN "references" m ON m.file_path = r.file_path AND m.line_start = r.line_start
    AND m.kind = 'member' AND m.column_start IN (r.column_end + 1, r.column_end + 2)
    AND m.name = ?1
  WHERE s.name = ?2 AND s.kind = 'enum'"#;

/// An enum member has no calls and no symbol of its own. So the answer is this
/// sentence.
fn enum_member(db: &Connection, holder: &str, name: &str) -> rusqlite::Result<Option<String>> {
    let enums: Vec<(Place, bool)> =
        rows(db, ENUMS, [name, holder], |row| Ok((Place::read(row, 0)?, row.get(2)?)))?;
    let Some((place, has_member)) = enums.first() else { return Ok(None) };
    if !has_member {
        return Ok(Some(format!("The enum `{holder}` in {place} has no member `{name}`.")));
    }
    let mut reads: Vec<Place> =
        rows(db, READS_OF_ENUM_MEMBER, [name, holder], |row| Place::read(row, 0))?;
    reads.sort_by(Place::compare);
    let found = if reads.is_empty() {
        "No indexed code reads it by name. The recipe `unread-enum-members` says whether something may read it in another way"
            .to_owned()
    } else {
        let named: Vec<String> = reads.iter().take(READS_NAMED).map(ToString::to_string).collect();
        let more = match reads.len().saturating_sub(READS_NAMED) {
            0 => String::new(),
            more => format!(" and {}", count(more, "more line")),
        };
        format!(
            "{} it by name: {}{more}",
            if reads.len() == 1 {
                "1 line reads".to_owned()
            } else {
                format!("{} read", count(reads.len(), "line"))
            },
            named.join(", ")
        )
    };
    Ok(Some(format!(
        "`{holder}.{name}` is a member of the enum in {place}, which has no callers. {found}. `impact {holder}` lists all uses of the enum."
    )))
}

/// Why `Store.save` isn't found, although there is a `Store`.
pub(crate) fn why_no_member(db: &Connection, asked: &str) -> rusqlite::Result<Option<String>> {
    let Some(MemberName { holder, name, .. }) = split_member_name(asked) else {
        return Ok(None);
    };
    if has_rows(db, "SELECT 1 FROM symbols WHERE name = ? AND parent_name = ?", [name, holder])? {
        return Ok(None);
    }
    if let Some(answer) = enum_member(db, holder, name)? {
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
