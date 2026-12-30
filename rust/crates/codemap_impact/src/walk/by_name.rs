//! What can be said of a function in a language whose names nobody follows yet:
//! who calls something with its name, and what the calls in it are called. One
//! step in each direction, because a second one would only add up guesses.

use std::rc::Rc;

use codemap_db::unfollowed::PATHS;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;

use super::definitions::{By, CallSite, find_call_sites};
use super::target::{Among, is_in_scope, resolve_target_among};
use super::{CallsOfCaller, Direction, Directions, Edge, Kind, Target, WalkedNode};
use crate::sql::rows;

/// The target if only files of such languages define it.
pub(crate) fn find_unfollowed(
    db: &Connection,
    asked: &str,
    in_path: Option<&str>,
) -> rusqlite::Result<Option<Target>> {
    let in_scope = |among| {
        let mut target = resolve_target_among(db, asked, among)?;
        if let Some(scope) = in_path {
            target.matched_in.retain(|file| is_in_scope(file, scope));
        }
        Ok::<_, rusqlite::Error>(target)
    };
    let target = in_scope(Among::Unfollowed)?;
    if target.kind == Kind::File || target.matched_in.is_empty() {
        return Ok(None);
    }
    Ok(in_scope(Among::Followed)?.matched_in.is_empty().then_some(target))
}

pub(crate) fn walk_by_name(
    db: &Connection,
    target: &Target,
    direction: Directions,
) -> rusqlite::Result<Vec<WalkedNode>> {
    let mut nodes = Vec::new();
    if direction != Directions::Down {
        nodes.extend(callers(db, target)?);
        nodes.extend(subclasses(db, target)?);
    }
    if direction != Directions::Up {
        nodes.extend(callees(db, target)?);
    }
    Ok(nodes)
}

fn callers(db: &Connection, target: &Target) -> rusqlite::Result<Vec<WalkedNode>> {
    // Many calls share a name, so each name is compared once.
    let sql = format!(
        "WITH names(name) AS MATERIALIZED (SELECT DISTINCT callee_name FROM calls)
         SELECT c.id FROM names n CROSS JOIN calls c ON c.callee_name = n.name
         WHERE (n.name = ?1 OR substr(n.name, -length(?1) - 1) = '.' || ?1)
           AND c.file_path IN {PATHS}
         ORDER BY c.file_path, c.line_start, c.column_start"
    );
    let ids: Vec<i64> = rows(db, &sql, [&target.name], |row| row.get(0))?;
    let mut by_caller: IndexMap<(String, Option<i64>, String), Vec<Rc<CallSite>>> = IndexMap::new();
    for call in find_call_sites(db, By::Id, &ids)? {
        let caller = (call.file_path.clone(), call.caller_symbol_id, call.caller_name.clone());
        by_caller.entry(caller).or_default().push(Rc::new(call));
    }
    let line_of = |id: Option<i64>| -> rusqlite::Result<Option<u32>> {
        let found = rows(db, "SELECT name_line FROM symbols WHERE id = ?", [id], |row| row.get(0))?;
        Ok(found.first().copied())
    };
    by_caller
        .into_iter()
        .map(|((file_path, symbol_id, name), calls)| {
            Ok(WalkedNode {
                name: Some(name),
                line_start: line_of(symbol_id)?,
                symbol_id,
                by_name: true,
                calls: Some(CallsOfCaller {
                    lines: calls.iter().map(|call| call.line_start).collect(),
                    first: Rc::clone(&calls[0]),
                    callee_ids: IndexSet::new(),
                }),
                ..WalkedNode::new(1, Direction::Up, Edge::CalledByName, Kind::Symbol, file_path)
            })
        })
        .collect()
}

/// Classes that name the target as their base.
fn subclasses(db: &Connection, target: &Target) -> rusqlite::Result<Vec<WalkedNode>> {
    let sql = format!(
        "SELECT h.child_name, h.child_file_path, h.child_line_start, s.id
         FROM type_heritage h
         LEFT JOIN symbols s ON s.name = h.child_name AND s.file_path = h.child_file_path
           AND s.line_start = h.child_line_start
         WHERE h.base_simple_name = ? AND h.child_file_path IN {PATHS}
         ORDER BY h.child_file_path, h.child_line_start"
    );
    rows(db, &sql, [&target.name], |row| {
        let edge = Edge::ExtendedBy;
        Ok(WalkedNode {
            name: Some(row.get(0)?),
            line_start: Some(row.get(2)?),
            symbol_id: row.get(3)?,
            by_name: true,
            ..WalkedNode::new(1, Direction::Up, edge, Kind::Symbol, row.get(1)?)
        })
    })
}

fn callees(db: &Connection, target: &Target) -> rusqlite::Result<Vec<WalkedNode>> {
    let mut found = Vec::new();
    for file in &target.matched_in {
        let names: Vec<String> = rows(
            db,
            "SELECT c.callee_name
             FROM calls c CROSS JOIN symbols s ON s.id = c.caller_symbol_id
             WHERE c.caller_name = ?1 AND c.file_path = ?2 AND (?3 IS NULL OR s.parent_name = ?3)
             GROUP BY c.callee_name ORDER BY min(c.id)",
            (&target.name, file, &target.member_of),
            |row| row.get(0),
        )?;
        found.extend(names.into_iter().map(|name| WalkedNode {
            name: Some(name),
            by_name: true,
            ..WalkedNode::new(1, Direction::Down, Edge::Calls, Kind::Symbol, file.clone())
        }));
    }
    Ok(found)
}
