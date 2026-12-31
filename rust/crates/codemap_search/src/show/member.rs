use std::sync::LazyLock;

use codemap_db::rusqlite::{Connection, Result, params};
use codemap_text::js;
use regex::Regex;

/// `Store.save`, `Store#save` or `Store.#save`: the class, and the name.
pub fn split_member_name(asked: &str) -> Option<(&str, &str)> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([\p{ID_Continue}$]+)(?:\.#?|#)([\p{ID_Continue}$]+)$")
            .expect("a valid pattern")
    });
    let found = NAME.captures(asked)?;
    Some((found.get(1)?.as_str(), found.get(2)?.as_str()))
}

const PLACES_NAMED: usize = 3;

struct Holder {
    kind: String,
    path: String,
    line: u32,
    has_namesake: bool,
    bases: Option<String>,
}

/// `type Shape = { width: number }`, whose members are no symbols.
fn member_of_type(db: &Connection, holder: &str, name: &str) -> Result<Option<String>> {
    db.prepare_cached(
        "SELECT m.file_path, m.line_start, m.type, EXISTS (
           SELECT 1 FROM symbols s
           WHERE s.name = m.symbol_name AND s.kind = 'component' AND s.file_path = m.file_path
         ) FROM type_members m
         WHERE m.name = ? AND m.symbol_name = ? ORDER BY m.file_path, m.line_start LIMIT 1",
    )?
    .query_map([name, holder], |row| {
        let (path, line): (String, u32) = (row.get(0)?, row.get(1)?);
        let written = row.get::<_, Option<String>>(2)?;
        let written = written.map_or_else(String::new, |written| format!(": {written}"));
        let what = format!("in {path}:{line}: `{name}{written}`");
        Ok(if row.get(3)? {
            format!(
                "`{holder}.{name}` is a prop of the component {what}. `impact {holder}.{name}` lists the tags that set it."
            )
        } else {
            format!(
                "`{holder}.{name}` is a member of the type {what}. Show the whole type with the name `{holder}`."
            )
        })
    })?
    .next()
    .transpose()
}

/// Why nothing was found for `Store.save`, if the index knows a `Store`.
pub fn why_no_member(db: &Connection, asked: &str) -> Result<Option<String>> {
    let Some((holder, name)) = split_member_name(asked) else { return Ok(None) };
    let known = "SELECT 1 FROM symbols WHERE name = ? AND parent_name = ?";
    if db.prepare_cached(known)?.exists([name, holder])? {
        return Ok(None);
    }
    if let Some(of_type) = member_of_type(db, holder, name)? {
        return Ok(Some(of_type));
    }
    let holders: Vec<Holder> = db
        .prepare_cached(
            "SELECT kind, file_path, line_start, EXISTS (
               SELECT 1 FROM symbols m WHERE m.name = ? AND m.file_path = s.file_path
             ), (
               SELECT GROUP_CONCAT(h.base_simple_name, ', ') FROM type_heritage h
               WHERE h.child_name = s.name AND h.child_file_path = s.file_path
             )
             FROM symbols s WHERE name = ? AND kind != 'param'
             ORDER BY file_path, line_start",
        )?
        .query_map(params![name, holder], |row| {
            Ok(Holder {
                kind: row.get(0)?,
                path: row.get(1)?,
                line: row.get(2)?,
                has_namesake: row.get(3)?,
                bases: row.get(4)?,
            })
        })?
        .collect::<Result<_>>()?;
    let classes: Vec<_> =
        holders.iter().filter(|one| matches!(&*one.kind, "class" | "interface")).collect();
    if classes.is_empty() {
        let object = holders.iter().find(|one| one.has_namesake);
        return Ok(object.map(|Holder { path, .. }| {
            format!(
                "Codemap knows the members of classes, not those of `{holder}`. {path} defines a `{name}`: ask for `{name}` alone."
            )
        }));
    }
    let places: Vec<_> = classes
        .iter()
        .take(PLACES_NAMED)
        .map(|Holder { path, line, .. }| format!("{path}:{line}"))
        .collect();
    let more = classes.len().checked_sub(PLACES_NAMED).filter(|more| *more > 0);
    let more =
        more.map_or_else(String::new, |more| format!(" and {}", js::counted(more, "more place")));
    let bases =
        classes.iter().find_map(|one| one.bases.as_deref()).filter(|bases| !bases.is_empty());
    let hint = bases.map_or_else(String::new, |bases| {
        format!(" Look in what it extends or implements: {bases}.")
    });
    let places = places.join(", ");
    Ok(Some(format!("`{holder}` has no member `{name}` of its own ({places}{more}).{hint}")))
}
