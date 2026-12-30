//! The expected rows come from the TypeScript version, which is tested with the
//! same cases in `src/js-cases.test.ts`. Each line has one file: its path, its
//! source, and the rows without what is missing, false or empty.

use std::fs;
use std::path::Path;

use codemap_js::Allocator;
use codemap_text::{markers, suppressions};
use serde_json::{Map, Value, json};

#[test]
fn reads_every_case_like_the_typescript_version() {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/cases");
    let mut cases = 0;
    let mut wrong = Vec::new();
    for entry in fs::read_dir(folder).unwrap() {
        let file = entry.unwrap().path();
        for line in fs::read_to_string(&file).unwrap().split_terminator('\n') {
            let case: Value = serde_json::from_str(line).unwrap();
            let (path, source) = (case["path"].as_str().unwrap(), case["source"].as_str().unwrap());
            let found = rows_of(path, source);
            cases += 1;
            wrong.extend(difference(&case["rows"], &found).map(|text| format!("{source}\n{text}")));
        }
    }
    assert!(cases > 300, "only {cases} cases were found");
    assert!(wrong.is_empty(), "{} cases differ. The first:\n{}", wrong.len(), wrong[0]);
}

fn rows_of(path: &str, source: &str) -> Value {
    let arena = Allocator::new();
    let mut rows = codemap_js::extract_script_parts(&arena, source, path)
        .map_or_else(|| json!(codemap_js::extract(&arena, source, path)), |rows| json!(rows));
    rows["markers"] = json!(markers(source));
    rows["suppressions"] = json!(suppressions(source));
    plain(rows).unwrap_or_default()
}

fn plain(value: Value) -> Option<Value> {
    match value {
        Value::Null | Value::Bool(false) => None,
        Value::Array(rows) if rows.is_empty() => None,
        Value::Array(rows) => Some(rows.into_iter().filter_map(plain).collect()),
        Value::Object(fields) => {
            let fields: Map<_, _> =
                fields.into_iter().filter_map(|(key, value)| Some((key, plain(value)?))).collect();
            Some(Value::Object(fields))
        }
        value => Some(value),
    }
}

/// The first row that differs.
fn difference(expected: &Value, found: &Value) -> Option<String> {
    let nothing = Map::new();
    let expected = expected.as_object().unwrap_or(&nothing);
    let found = found.as_object().unwrap_or(&nothing);
    expected.keys().chain(found.keys()).find_map(|table| {
        let rows_in = |all: &Map<String, Value>| match all.get(table) {
            None => Vec::new(),
            Some(Value::Array(rows)) => rows.clone(),
            Some(row) => vec![row.clone()],
        };
        let (should, is) = (rows_in(expected), rows_in(found));
        let at = (0..should.len().max(is.len())).find(|&at| should.get(at) != is.get(at))?;
        let show =
            |rows: &[Value]| rows.get(at).map_or_else(|| "nothing".to_owned(), Value::to_string);
        Some(format!("{table}, row {at}\n  - {}\n  + {}", show(&should), show(&is)))
    })
}

/// What a function returns is written out with the names inside of it.
#[test]
fn a_type_that_doubles_with_each_step_stays_short() {
    let steps: Vec<_> =
        (0..40).map(|n| format!("const v{} = {{ a: v{n}, b: v{n} }};", n + 1)).collect();
    let doubles = format!("function f() {{ const v0 = outer; {} return v40; }}", steps.join(" "));
    let chain = format!("start(){};", ".next()".repeat(1000));
    for source in [doubles, chain] {
        let rows = rows_of("x.ts", &source).to_string();
        assert!(rows.len() < 400_000, "{} bytes", rows.len());
    }
}

/// Each of these levels takes stack, in oxc and in the walk.
#[test]
fn survives_a_million_levels() {
    let nested = [
        ("a.ts", "[", "]"),
        ("a.js", "[\n", "]\n"),
        ("a.ts", "[", ""),
        ("a.ts", "[1,", "]"),
        ("a.ts", "!", ""),
        ("a.ts", "a=>", ""),
        ("a.ts", "a?b:", ""),
        ("a.ts", "1+", ""),
        ("a.ts", "new ", ""),
        ("a.ts", "<A<A", ">>"),
        ("a.tsx", "<a>", "</a>"),
        ("a.ts", "`${", "}`"),
        ("a.ts", "class{a=", "}"),
        ("a.ts", "(function(){", "})()"),
    ];
    for (path, open, close) in nested {
        let text = |levels| format!("x = {}1{};", open.repeat(levels), close.repeat(levels));
        let arena = Allocator::new();
        // Deeper than the stack of a test allows, but not too deep.
        codemap_js::extract(&arena, &text(2_000), path);
        let source = text(1_000_000);
        let rows = codemap_js::extract(&arena, &source, path);
        assert_eq!(rows.parse_errors[0].message, "nested too deeply to parse", "{open}");
        assert!(rows.references.is_empty(), "{open}");
    }
}

#[test]
fn reads_a_file_that_only_looks_too_deep() {
    let source = format!("export const a = \"{}\";", "x+".repeat(20_000));
    let arena = Allocator::new();
    let rows = codemap_js::extract(&arena, &source, "a.ts");
    assert!(rows.parse_errors.is_empty());
    assert_eq!(rows.symbols.len(), 1);
}
