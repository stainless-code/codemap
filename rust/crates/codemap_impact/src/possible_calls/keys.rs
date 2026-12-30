//! Calls like `handlers[event]()`, whose key is known or not.

use std::sync::LazyLock;

use codemap_names::KNOWN_KEY;
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use serde::Serialize;

use super::importables::Importable;
use super::{StepCall, StepIds, WalkStep};
use crate::sql::{NOT_IMPORT_OR_EXPORT, json, rows};

static CALLS_THROUGH_KEYS: LazyLock<String> =
    LazyLock::new(|| format!(include_str!("calls_through_keys.sql"), known_key = KNOWN_KEY));

/// The key is the name of the function.
pub(super) fn find_calls_through_keys(
    db: &Connection,
    in_objects: &[StepIds],
) -> rusqlite::Result<Vec<StepCall>> {
    if in_objects.is_empty() {
        return Ok(Vec::new());
    }
    rows(db, &CALLS_THROUGH_KEYS, [json(in_objects)], StepCall::read)
}

static CALLS_THROUGH_OPEN_KEYS: LazyLock<String> = LazyLock::new(|| {
    format!(
        include_str!("calls_through_open_keys.sql"),
        known_key = KNOWN_KEY,
        not_import_or_export = NOT_IMPORT_OR_EXPORT,
    )
});

#[derive(Serialize)]
struct DefaultExport<'a> {
    step: usize,
    file_path: &'a str,
}

/// The key can be anything, and the object is one that may hold the function.
pub(super) fn find_calls_through_open_keys(
    db: &Connection,
    importables: &[Importable],
    steps: &[WalkStep],
    in_objects: &[StepIds],
) -> rusqlite::Result<Vec<StepCall>> {
    if in_objects.is_empty() {
        return Ok(Vec::new());
    }
    let asked: FxHashSet<_> = in_objects.iter().map(|one| one.step).collect();
    let holders: Vec<_> = importables.iter().filter(|one| asked.contains(&one.step)).collect();
    let held: FxHashSet<_> = holders.iter().map(|one| one.step).collect();
    let others: Vec<_> = in_objects
        .iter()
        .filter(|one| !held.contains(&one.step))
        .map(|one| DefaultExport { step: one.step, file_path: &steps[one.step].file_path })
        .collect();
    rows(db, &CALLS_THROUGH_OPEN_KEYS, [json(&holders), json(&others)], StepCall::read)
}
