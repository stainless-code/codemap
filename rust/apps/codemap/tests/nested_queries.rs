//! SQLite 3.54.1 on Linux counts each subquery of a query, and stops at 1,000 with
//! "VIEWs and/or subqueries nested too deep". It puts a CTE or a view in each
//! place that names it, so a few steps on top of each other are enough. Whoever
//! asks the index with another program has that SQLite.

#![expect(clippy::unwrap_used, clippy::indexing_slicing, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs;

use regex::Regex;

const RECIPES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../templates/recipes");
const SCHEMA: &str = include_str!("../../../crates/codemap_db/src/schema/tables.sql");
const MOST: usize = 600;
/// Nobody has made it smaller yet.
const LARGER: [(&str, usize); 1] = [("call-path", 950)];

/// The parts that a query can name, each with the parts that it can name itself.
type Known = BTreeMap<String, usize>;

struct Counter {
    select: Regex,
    named: Regex,
    head: Regex,
}

impl Counter {
    fn new() -> Self {
        Self {
            select: Regex::new(r"(?i)\bSELECT\b").unwrap(),
            named: Regex::new(r"(?i)\b(?:FROM|JOIN)\s+\(?\s*(\w+)").unwrap(),
            head: Regex::new(
                r"(?i)^\s*,?\s*(\w+)\s*(?:\([^)]*\))?\s*AS\s*(?:NOT\s+)?(?:MATERIALIZED\s*)?\(",
            )
            .unwrap(),
        }
    }

    /// How many subqueries SQLite sees in `sql`.
    fn count(&self, sql: &str, known: &Known) -> usize {
        let sql = sql.trim_ascii_start();
        let lower = sql.to_ascii_lowercase();
        let Some(mut rest) = lower.strip_prefix("with").map(|rest| &sql[sql.len() - rest.len()..])
        else {
            return self.count_body(sql, "", known);
        };
        if let Some(behind) = rest.trim_ascii_start().strip_prefix("RECURSIVE") {
            rest = behind;
        }
        let mut known = known.clone();
        while let Some(head) = self.head.captures(rest) {
            let start = head[0].len();
            let end = start + end_of_brackets(&rest[start..]);
            let name = head[1].to_owned();
            let count = self.count_part(&rest[start..end], &name, &known);
            known.insert(name, count);
            rest = &rest[end + 1..];
        }
        self.count_body(rest, "", &known)
    }

    fn count_part(&self, sql: &str, own_name: &str, known: &Known) -> usize {
        if sql.trim_ascii_start().to_ascii_lowercase().starts_with("with") {
            self.count(sql, known)
        } else {
            self.count_body(sql, own_name, known)
        }
    }

    fn count_body(&self, sql: &str, own_name: &str, known: &Known) -> usize {
        let named = self.named.captures_iter(sql).map(|named| {
            if &named[1] == own_name { 1 } else { known.get(&named[1]).copied().unwrap_or(0) }
        });
        self.select.find_iter(sql).count() + named.sum::<usize>()
    }
}

/// Where the bracket ends that is open at the start.
fn end_of_brackets(sql: &str) -> usize {
    let mut depth = 1;
    sql.find(|c| {
        depth += match c {
            '(' => 1,
            ')' => -1,
            _ => 0,
        };
        depth == 0
    })
    .unwrap()
}

/// Without comments and texts, which can hold brackets.
fn without_texts(sql: &str) -> String {
    let notes = Regex::new(r"(?m)--.*$").unwrap().replace_all(sql, "").into_owned();
    Regex::new(r"'(?:[^']|'')*'").unwrap().replace_all(&notes, "''").into_owned()
}

#[test]
fn every_bundled_recipe_stays_far_below_the_limit() {
    let counter = Counter::new();
    let schema = without_texts(SCHEMA);
    let views = Regex::new(r"(?s)CREATE VIEW IF NOT EXISTS (\w+) AS(.*?);\n").unwrap();
    let mut known = Known::new();
    // A view can name one that comes later.
    for _ in 0..3 {
        for view in views.captures_iter(&schema) {
            let count = counter.count(&view[2], &known);
            known.insert(view[1].to_owned(), count);
        }
    }
    assert!(known["framework_entry_files"] > 20, "{known:?}");
    let mut too_large = Vec::new();
    for file in fs::read_dir(RECIPES).unwrap() {
        let path = file.unwrap().path();
        if path.extension().is_none_or(|ending| ending != "sql") {
            continue;
        }
        let name = path.file_stem().unwrap().to_str().unwrap().to_owned();
        let count = counter.count(&without_texts(&fs::read_to_string(&path).unwrap()), &known);
        let own = LARGER.iter().find(|(recipe, _)| *recipe == name);
        if count > own.map_or(MOST, |(_, most)| *most) {
            too_large.push(format!("{name} has {count} subqueries"));
        }
    }
    assert!(too_large.is_empty(), "Name each step in fewer places:\n{}", too_large.join("\n"));
}

#[test]
fn a_step_counts_in_each_place_that_names_it() {
    let sql =
        "WITH a AS (SELECT 1), b(x) AS MATERIALIZED (SELECT * FROM a JOIN a) SELECT * FROM b, c";
    let known = Known::from([("a".to_owned(), 50)]);
    assert_eq!(Counter::new().count(sql, &known), 1 + 1 + 2);
}
