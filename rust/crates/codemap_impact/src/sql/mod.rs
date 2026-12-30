//! The longer queries, one per file, and short ways to ask them.
//!
//! The rows of a query come in the order in which SQLite finds them, unless it
//! sorts them. `CROSS JOIN` fixes that order, so don't turn it into `JOIN`.

use rusqlite::{Connection, Params, Row};
use serde::Serialize;

/// For a row `r` of `references`: it isn't a name in an import or an export.
pub const NOT_IMPORT_OR_EXPORT: &str = include_str!("not_import_or_export.sql");

/// For a row `r` of `references`: it isn't the name in `</Name>`.
pub(crate) const NOT_CLOSING_TAG: &str = "(r.kind != 'jsx' OR EXISTS (
  SELECT 1 FROM jsx_elements e
  WHERE e.file_path = r.file_path AND e.line_start = r.line_start
    AND e.column_start = r.column_start))";

/// `offers(id, name, file_path)`: under which names which files export the
/// symbols of a JSON array.
pub const OFFERS: &str = include_str!("offers.sql");

/// For a row `e` of `package_entries`: what an import of it says.
pub const ENTRY_NAME: &str =
    "e.package_name || CASE e.subpath WHEN '.' THEN '' ELSE substr(e.subpath, 2) END";

/// `namespaces(file_path, name, module)`: which exports stand for whole files.
pub const NAMESPACES: &str = include_str!("namespaces.sql");

/// The calls `c` of a member with one of the names in a JSON array, on an
/// object of which nobody knows the class.
pub const CALLS_ON_UNKNOWN_CLASS: &str = r#"
  FROM json_each(?) wanted
  CROSS JOIN "references" r ON r.name = wanted.value AND r.kind = 'member'
  CROSS JOIN calls c ON c.file_path = r.file_path
    AND c.line_start = r.line_start AND c.column_start = r.column_start
    AND c.callee_symbol_id IS NULL AND c.provenance = 'ast'"#;

pub(crate) fn rows<T>(
    db: &Connection,
    sql: &str,
    params: impl Params,
    read: impl FnMut(&Row) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    db.prepare_cached(sql)?.query_map(params, read)?.collect()
}

pub(crate) fn has_rows(db: &Connection, sql: &str, params: impl Params) -> rusqlite::Result<bool> {
    db.prepare_cached(sql)?.exists(params)
}

/// Lists go into a query as one text, read by `json_each`.
pub(crate) fn json(value: &(impl Serialize + ?Sized)) -> String {
    serde_json::to_string(value).expect("plain values")
}

/// An answer leaves out what isn't the case.
#[expect(clippy::trivially_copy_pass_by_ref, reason = "`serde` passes it like this")]
pub(crate) fn is_false(value: &bool) -> bool {
    !value
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "`serde` passes it like this")]
pub(crate) fn is_zero(value: &usize) -> bool {
    *value == 0
}
