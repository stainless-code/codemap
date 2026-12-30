use std::rc::Rc;

use rusqlite::Connection;

use super::breadth::{Limits, Step, breadth_first};
use super::{Backend, Direction, Edge, Kind, Walk, WalkedNode};
use crate::sql::{json, rows};

struct File(String);

impl Step for File {
    type Node = String;

    fn node(&self) -> String {
        self.0.clone()
    }

    fn name_in_file(&self) -> (String, String) {
        (String::new(), self.0.clone())
    }

    fn is_end(&self) -> bool {
        false
    }
}

pub(super) fn walk_files(
    walk: &Walk,
    backend: Backend,
    direction: Direction,
) -> rusqlite::Result<Vec<WalkedNode>> {
    let (table, importer, imported, up, down) = match backend {
        Backend::Imports => {
            ("imports", "file_path", "resolved_path", Edge::ImportedBy, Edge::Imports)
        }
        _ => ("dependencies", "from_path", "to_path", Edge::DependedOnBy, Edge::DependsOn),
    };
    let (from, to, edge) = match direction {
        Direction::Up => (imported, importer, up),
        Direction::Down => (importer, imported, down),
    };
    let next = format!(
        "SELECT DISTINCT c.{to} FROM json_each(?) frontier
         CROSS JOIN {table} c ON c.{from} = frontier.value
         WHERE c.{to} IS NOT NULL
         ORDER BY c.{to}"
    );
    let start = walk.target.matched_in.first().unwrap_or(&walk.target.name).clone();
    let read = |db: &Connection, files: &[&str]| {
        rows(db, &next, [json(files)], |row| Ok(File(row.get(0)?)))
    };
    let limits = Limits { depth: walk.depth_limit, rows: walk.row_cap };
    let reached = breadth_first(&limits, [start.clone()], &[], |frontier: &[Rc<File>], depth| {
        let files: Vec<_> =
            if depth == 0 { vec![&*start] } else { frontier.iter().map(|file| &*file.0).collect() };
        read(walk.db, &files)
    })?;
    let node = |file: super::breadth::Reached<File>| {
        WalkedNode::new(file.depth, direction, edge, Kind::File, file.step.0.clone())
    };
    Ok(reached.into_iter().map(node).collect())
}
