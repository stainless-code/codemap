//! What an index says, without the numbers of its rows: an update may give
//! others than a new index does.

use std::collections::BTreeMap;

use codemap_db::rusqlite::Connection;
use codemap_db::rusqlite::types::Value;
use rustc_hash::FxHashMap;

/// Texts by table, in an order that doesn't depend on the numbers.
pub(crate) type Rows = BTreeMap<String, Vec<String>>;

const NOT_COMPARED: [&str; 6] =
    ["id", "indexed_at", "last_modified", "created_at", "computed_at", "cycle_id"];
/// Times, and what depends on the folder of the project.
const NOT_COMPARED_FACTS: &str = "('indexed_at', 'files_listed_at', 'import_folders', 'index_settings', 'project_root', 'index_fingerprint')";

/// They name a row of another table, but the schema doesn't say so.
const LINKS_WITHOUT_KEY: [(&str, &str); 3] = [
    ("caller_symbol_id", "symbols"),
    ("receiver_symbol_id", "symbols"),
    ("parent_element_id", "jsx_elements"),
];

pub(crate) fn read(db: &Connection) -> Rows {
    let mut texts = Texts { db, by_id: FxHashMap::default() };
    let tables: Vec<String> = db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    tables
        .into_iter()
        .map(|table| {
            let mut rows: Vec<String> =
                texts.read(&table).into_iter().map(|(_, text)| text).collect();
            rows.sort_unstable();
            (table, rows)
        })
        .collect()
}

struct Texts<'a> {
    db: &'a Connection,
    by_id: FxHashMap<String, FxHashMap<i64, String>>,
}

impl Texts<'_> {
    fn of(&mut self, table: &str, id: i64) -> String {
        if !self.by_id.contains_key(table) {
            let rows = self.read(table).into_iter();
            let texts = rows.map(|(id, text)| (id.unwrap(), text)).collect();
            self.by_id.insert(table.to_owned(), texts);
        }
        self.by_id[table].get(&id).cloned().unwrap_or_else(|| "MISSING".to_owned())
    }

    fn read(&mut self, table: &str) -> Vec<(Option<i64>, String)> {
        let mut links: FxHashMap<String, String> = LINKS_WITHOUT_KEY
            .iter()
            .map(|&(column, table)| (column.to_owned(), table.to_owned()))
            .collect();
        let keys =
            "SELECT \"from\", \"table\" FROM pragma_foreign_key_list(?, 'main') WHERE \"table\" <> 'files'";
        links.extend(
            self.db
                .prepare(keys)
                .unwrap()
                .query_map([table], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .map(Result::unwrap),
        );
        let filter = if table == "meta" {
            format!("WHERE key NOT IN {NOT_COMPARED_FACTS}")
        } else {
            String::new()
        };
        let mut statement =
            self.db.prepare(&format!("SELECT * FROM \"{table}\" {filter}")).unwrap();
        let columns: Vec<String> = statement.column_names().map(str::to_owned).collect();
        let mut rows = statement.query([]).unwrap();
        let mut texts = Vec::new();
        while let Some(row) = rows.next().unwrap() {
            let mut id = None;
            let mut cells = Vec::new();
            for (index, column) in columns.iter().enumerate() {
                let value: Value = row.get(index).unwrap();
                if let (Value::Integer(value), "id") = (&value, column.as_str()) {
                    id = Some(*value);
                }
                if NOT_COMPARED.contains(&column.as_str()) {
                    continue;
                }
                let text = match (value, links.get(column)) {
                    // Of a row of the same table, only whether there is one.
                    (Value::Integer(_), Some(target)) if target == table => "a row".to_owned(),
                    (Value::Integer(id), Some(target)) => format!("({})", self.of(target, id)),
                    (value, _) => format!("{value:?}"),
                };
                cells.push(format!("{column}={text}"));
            }
            texts.push((id, cells.join(" | ")));
        }
        texts
    }
}
