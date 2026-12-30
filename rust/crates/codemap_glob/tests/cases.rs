//! The expected files come from the TypeScript version, which is tested with
//! the same patterns in `src/glob-cases.test.ts`.

use codemap_glob::Globs;
use serde_json::Value;

#[test]
fn takes_the_same_files_as_the_typescript_version() {
    let all: Value = serde_json::from_str(include_str!("cases.json")).unwrap();
    let texts = |value: &Value| -> Vec<String> {
        value.as_array().unwrap().iter().map(|text| text.as_str().unwrap().to_owned()).collect()
    };
    let paths = texts(&all["paths"]);
    let mut wrong = Vec::new();
    for case in all["cases"].as_array().unwrap() {
        let patterns = texts(&case["patterns"]);
        let globs = Globs::new(&patterns, &[]);
        let mut taken: Vec<String> =
            paths.iter().filter(|path| globs.takes(path)).cloned().collect();
        taken.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        if taken != texts(&case["takes"]) {
            wrong.push(format!("{patterns:?}\n  is     {taken:?}\n  should {}", case["takes"]));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
