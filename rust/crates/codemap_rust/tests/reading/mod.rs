//! Reads a small file.

use codemap_db::rows::{Read, Rows, Table};
use codemap_rust::extract;

/// The values of each row, with `-` for none.
pub(crate) fn rows<const N: usize>(source: &str, table: Table, columns: [&str; N]) -> Vec<String> {
    let mut rows = Rows::default();
    let place = rows.text("src/a.rs");
    extract(source, &mut rows, place, false);
    let shown = |value: Read| {
        let text = value.text().map(ToOwned::to_owned);
        text.or_else(|| value.number().map(|one| one.to_string())).unwrap_or_else(|| "-".to_owned())
    };
    rows.read(table, columns).map(|row| row.map(shown).join(" ")).collect()
}
