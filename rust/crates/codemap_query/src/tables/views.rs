//! `calls` and `references` are views that look up the path of the file for each
//! row. Some queries are faster without that:
//!
//! - Those that never say `file_path`. SQLite looks it up all the same.
//! - `LEFT JOIN calls`. SQLite can't look into a view of two tables there, so it
//!   would write all calls into a table of its own first, for each query.

use codemap_answers::{Rows, sql};
use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection};

use super::while_writable;

/// Views over a table and the paths of its files.
const VIEWS: [&str; 2] = ["calls", "references"];

/// The rows of a query of somebody else.
pub(crate) fn read(
    db: &Connection,
    sql: &str,
    values: &[Value],
    most_megabytes: Option<usize>,
) -> rusqlite::Result<Rows> {
    let views = put_in_front(db, sql)?;
    let rows = Rows::read_at_most(db, sql, values, most_megabytes);
    // What codemap asks itself finds rows by path.
    drop_views(db, &views)?;
    rows
}

/// Puts views in front of those of the index that read one table only, if this
/// query is faster with them.
fn put_in_front(db: &Connection, sql: &str) -> rusqlite::Result<Vec<&'static str>> {
    let sources = sql::sources(sql);
    let has_path = has_path(sql);
    let is_wanted = |view: &str| {
        sources.iter().any(|source| source.table == view && (source.is_optional || !has_path))
    };
    let views: Vec<&str> = VIEWS.into_iter().filter(|view| is_wanted(view)).collect();
    if views.is_empty() {
        return Ok(views);
    }
    if !has_path {
        add_views(db, &views)?;
        return Ok(views);
    }
    // Whoever runs a query that is wrong tells what is wrong with it.
    let before = count_full_reads(db, sql).unwrap_or(0);
    if before == 0 {
        return Ok(Vec::new());
    }
    add_views(db, &views)?;
    // Such a view finds no rows by the path of their file.
    if count_full_reads(db, sql)? < before {
        return Ok(views);
    }
    drop_views(db, &views)?;
    Ok(Vec::new())
}

/// Whoever writes SQL can't see why this takes long.
pub(crate) fn why_slow(db: &Connection, sql: &str) -> rusqlite::Result<Option<String>> {
    /// To copy them takes about a second.
    const MANY: i64 = 1_000_000;

    let is_optional = |view: &str| {
        sql::sources(sql).iter().any(|source| source.is_optional && source.table == view)
    };
    if !VIEWS.into_iter().any(is_optional) {
        return Ok(None);
    }
    let in_front = put_in_front(db, sql)?;
    drop_views(db, &in_front)?;
    if !in_front.is_empty() || count_full_reads(db, sql)? == 0 {
        return Ok(None);
    }
    for view in VIEWS.into_iter().filter(|view| is_optional(view)) {
        let last = format!("SELECT ifnull(max(id), 0) FROM main.\"{view}\"");
        let count: i64 = db.query_row(&last, [], |row| row.get(0))?;
        if count >= MANY {
            return Ok(Some(format!(
                "This `LEFT JOIN` copies all rows of `{view}` first, because it finds them by path only. `NOT EXISTS (SELECT 1 FROM ...)`, or a join on their names or symbols, is faster."
            )));
        }
    }
    Ok(None)
}

/// Whether a query may find or join rows by the path of their file.
fn has_path(sql: &str) -> bool {
    sql::tokens(sql).iter().any(|token| {
        let name = token.trim_matches(['"', '`', '[', ']']);
        ["file_path", "NATURAL"].iter().any(|word| name.eq_ignore_ascii_case(word))
    })
}

fn drop_views(db: &Connection, views: &[&str]) -> rusqlite::Result<()> {
    if views.is_empty() {
        return Ok(());
    }
    while_writable(db, || {
        remove(db, views)?;
        codemap_db::show_paths(db)
    })
}

fn remove(db: &Connection, views: &[&str]) -> rusqlite::Result<()> {
    let remove = |view| db.execute_batch(&format!("DROP VIEW IF EXISTS temp.\"{view}\""));
    views.iter().try_for_each(remove)
}

/// The columns of the views that all connections have, but the path is looked up only where a
/// query asks for it.
fn add_views(db: &Connection, views: &[&str]) -> rusqlite::Result<()> {
    let mut names = db.prepare("SELECT name FROM pragma_table_info(?, 'main')")?;
    let mut add = |view: &&str| {
        let columns: Vec<String> = names
            .query_map([view], |row| {
                let name: String = row.get(0)?;
                let is_path = name == "file";
                let path = "(SELECT path FROM main.file_numbers f WHERE f.id = file) AS file_path";
                Ok(if is_path { path.to_owned() } else { name })
            })?
            .collect::<Result<_, _>>()?;
        let columns = columns.join(", ");
        db.execute_batch(&format!(
            "CREATE TEMP VIEW \"{view}\" AS SELECT {columns} FROM main.\"{view}\""
        ))
    };
    while_writable(db, || {
        remove(db, views)?;
        views.iter().try_for_each(&mut add)
    })
}

/// How often the query reads all rows of such a table or view.
fn count_full_reads(db: &Connection, sql: &str) -> rusqlite::Result<usize> {
    let mut steps = db.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?;
    let mut steps = steps.query([])?;
    let mut copied: Vec<i64> = Vec::new();
    let mut count = 0;
    while let Some(step) = steps.next()? {
        let what: String = step.get("detail")?;
        if VIEWS.iter().any(|view| what.strip_prefix("MATERIALIZE ") == Some(view)) {
            copied.push(step.get("id")?);
            count += 1;
        } else if ["main.calls", "main.references"].iter().any(|table| what.contains(table))
            && !copied.contains(&step.get("parent")?)
        {
            let reads_all = what.starts_with("SCAN")
                || ["ANY(file)", "AUTOMATIC"].iter().any(|way| what.contains(way));
            count += usize::from(reads_all);
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// So many calls that SQLite would rather not read them all.
    const MANY: usize = 500;

    fn index(calls: usize) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        codemap_db::create_tables(&db).unwrap();
        codemap_db::create_indexes(&db).unwrap();
        codemap_db::create_link_indexes(&db).unwrap();
        db.execute_batch(&format!(
            "INSERT INTO files (path, content_hash, size, line_count, language, last_modified,
               indexed_at) VALUES ('a.ts', '', 0, 1, 'ts', 0, 0), ('b.ts', '', 0, 1, 'ts', 0, 0),
               ('empty.ts', '', 0, 1, 'ts', 0, 0);
             CREATE TEMP TABLE numbers AS WITH RECURSIVE numbers(n) AS (
               SELECT 0 UNION ALL SELECT n + 1 FROM numbers LIMIT {calls}) SELECT n FROM numbers;
             INSERT INTO main.calls (file, caller_name, caller_scope, callee_name, line_start,
               column_start, column_end) SELECT 1 + n % 2, 'a', '', 'b' || n, n % 5, n, 1
               FROM numbers;
             INSERT INTO main.\"references\" (file, name, kind, line_start, column_start, column_end)
               SELECT 1 + n % 2, 'b' || n, 'value', n % 7, n, 1 FROM numbers;
             PRAGMA optimize = 0x10002;
             PRAGMA query_only = 1;"
        ))
        .unwrap();
        db
    }

    #[test]
    fn calls_that_may_be_missing_are_looked_up_one_by_one() {
        let db = index(MANY);
        let sql = "SELECT s.value, c.* FROM json_each('[\"b7\", \"c\"]') s
                   LEFT JOIN calls c ON c.callee_name = s.value ORDER BY 1";
        let read = || -> Vec<(String, Option<String>)> {
            let mut statement = db.prepare(sql).unwrap();
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get("file_path")?)));
            rows.unwrap().map(Result::unwrap).collect()
        };
        let before = read();
        assert_eq!(count_full_reads(&db, sql).unwrap(), 1);

        assert_eq!(put_in_front(&db, sql).unwrap(), ["calls"]);

        assert_eq!(count_full_reads(&db, sql).unwrap(), 0);
        assert_eq!(read(), before);
        assert_eq!(before, [("b7".into(), Some("b.ts".into())), ("c".into(), None)]);
    }

    /// All pairs of what stands around such a join, also where the other view is
    /// slower and so never comes in front.
    #[test]
    fn both_views_give_the_same_rows_in_the_same_order() {
        // With its column for the path, and one that no other row has.
        const LEFT: [(&str, &str, &str); 5] = [
            ("files", "path", "path"),
            ("calls", "file_path", "id"),
            ("\"references\"", "file_path", "id"),
            ("(SELECT 'a.ts' AS file_path UNION ALL SELECT 'gone.ts')", "file_path", "file_path"),
            ("(SELECT DISTINCT file_path FROM calls)", "file_path", "file_path"),
        ];
        const ON: [&str; 9] = [
            "1",
            "r.file_path = 'b.ts'",
            "r.file_path = l.PATH",
            "r.file_path = l.PATH AND r.line_start = 2",
            "r.line_start = 3 AND r.file_path > l.PATH",
            "r.id = 5",
            "r.NAME = 'b7'",
            "r.NAME = 'b7' AND r.file_path = l.PATH",
            "r.NAME = l.PATH",
        ];
        const WHERE: [&str; 6] = [
            "1",
            "r.id IS NULL",
            "r.file_path IS NULL OR r.id % 3 = 0",
            "r.file_path = 'a.ts'",
            "r.file_path GLOB 'b*' AND l.PATH IS NOT NULL",
            "EXISTS (SELECT 1 FROM calls c WHERE c.file_path = r.file_path AND c.id < r.id)",
        ];
        let db = index(40);
        let read = |sql: &str| -> Vec<Vec<Value>> {
            let mut statement = db.prepare(sql).expect(sql);
            let width = statement.column_count();
            let rows = statement.query_map([], |row| (0..width).map(|at| row.get(at)).collect());
            rows.unwrap().map(Result::unwrap).collect()
        };
        let mut found = 0;
        for (view, name) in [("calls", "callee_name"), ("references", "name")] {
            let queries: Vec<String> = LEFT
                .iter()
                .flat_map(|left| ON.map(|on| (left, on)))
                .flat_map(|(left, on)| WHERE.map(|filter| (left, on, filter)))
                .map(|((left, path, key), on, filter)| {
                    format!(
                        "SELECT r.*, l.* FROM {left} l LEFT JOIN \"{view}\" r ON {on} WHERE {filter}
                         ORDER BY l.{path}, r.file_path, r.id, l.{key} LIMIT 300"
                    )
                    .replace("PATH", path)
                    .replace("NAME", name)
                })
                .collect();
            let of_index: Vec<_> = queries.iter().map(|sql| read(sql)).collect();
            add_views(&db, &VIEWS).unwrap();
            for (sql, rows) in queries.iter().zip(of_index) {
                found += rows.len();
                assert_eq!(read(sql), rows, "{sql}");
            }
            drop_views(&db, &VIEWS).unwrap();
        }
        assert!(found > 10_000, "{found}");
    }

    #[test]
    fn a_faster_view_is_there_only_while_a_query_is_read() {
        let db = index(MANY);
        let by_name = "SELECT 1 FROM files f LEFT JOIN calls c ON c.callee_name = f.path";
        let by_path = "SELECT 1 FROM files f LEFT JOIN calls c ON c.file_path = f.path";
        let of_path = "SELECT c.file_path FROM files f LEFT JOIN calls c ON c.callee_name = f.path";
        let inner = "SELECT file_path FROM files f JOIN calls c ON c.callee_name = f.path";
        let count = "SELECT callee_name, count(*) FROM calls GROUP BY 1";
        for (sql, is_replaced) in [
            (by_name, true),
            (by_path, false),
            (of_path, true),
            (inner, false),
            (count, true),
            ("SELECT 1", false),
        ] {
            let views = put_in_front(&db, sql).unwrap();
            assert_eq!(views, if is_replaced { &["calls"][..] } else { &[] }, "{sql}");
            drop_views(&db, &views).unwrap();
        }
        assert_eq!(why_slow(&db, by_path).unwrap(), None);
        db.execute_batch("PRAGMA query_only = 0; UPDATE main.calls SET id = 1000000 WHERE id = 7")
            .unwrap();
        assert!(why_slow(&db, by_path).unwrap().unwrap().contains("all rows of `calls`"));
        for sql in [by_name, of_path, inner, count] {
            assert_eq!(why_slow(&db, sql).unwrap(), None, "{sql}");
        }
        read(&db, "SELECT nonsense FROM files LEFT JOIN calls", &[], None).unwrap_err();
        read(&db, "SELECT nonsense FROM calls", &[], None).unwrap_err();
        assert_eq!(read(&db, count, &[], None).unwrap().rows.len(), MANY);
        assert_eq!(count_full_reads(&db, by_name).unwrap(), 1);
    }
}
