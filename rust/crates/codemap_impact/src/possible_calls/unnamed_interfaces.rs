//! Calls through an interface that a class fits without naming it.

use std::sync::LazyLock;

use rusqlite::Connection;
use rustc_hash::FxHashSet;
use serde::Serialize;

use super::{StepCall, StepIds};
use crate::sql::{json, rows};

fn is_static(symbol: &str) -> String {
    format!("({symbol}.signature GLOB 'static *')")
}

fn is_public(symbol: &str) -> String {
    format!(
        "({symbol}.signature NOT GLOB 'private *' AND {symbol}.signature NOT GLOB 'protected *'
      AND {symbol}.name_column_end - {symbol}.name_column_start != length({symbol}.name) + 1)"
    )
}

static SAME_NAME: LazyLock<String> = LazyLock::new(|| {
    let (is_static, is_public) = (is_static("mine"), is_public("mine"));
    format!(include_str!("same_name.sql"), is_static = is_static, is_public = is_public)
});

static CALLS_OF_FITTING_INTERFACES: LazyLock<String> = LazyLock::new(|| {
    let (is_static, is_public) = (is_static("m"), is_public("m"));
    format!(
        include_str!("calls_of_fitting_interfaces.sql"),
        is_static = is_static,
        is_public = is_public
    )
});

/// A method and a member of an interface that has the same name.
#[derive(Serialize)]
struct SameName {
    step: usize,
    class_id: i64,
    is_static: bool,
    member_id: i64,
    interface_id: i64,
}

pub(super) fn find_calls_through_unnamed_interfaces(
    db: &Connection,
    methods: &[StepIds],
    named_members: &FxHashSet<i64>,
) -> rusqlite::Result<Vec<StepCall>> {
    if methods.is_empty() {
        return Ok(Vec::new());
    }
    let mut same_name = rows(db, &SAME_NAME, [json(methods)], |row| {
        Ok(SameName {
            step: row.get(0)?,
            class_id: row.get(1)?,
            is_static: row.get(2)?,
            member_id: row.get(3)?,
            interface_id: row.get(4)?,
        })
    })?;
    same_name.retain(|found| !named_members.contains(&found.member_id));
    if same_name.is_empty() {
        return Ok(Vec::new());
    }
    rows(db, &CALLS_OF_FITTING_INTERFACES, [json(&same_name)], StepCall::read)
}
