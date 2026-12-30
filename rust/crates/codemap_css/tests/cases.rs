//! The expected rows come from the TypeScript version, which is tested with
//! the same files in `src/css-cases.test.ts`.

use std::fs;
use std::path::Path;

use serde_json::{Value, json};

#[test]
fn reads_every_case_like_the_typescript_version() {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/cases");
    let mut cases = 0;
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|extension| extension != "css") {
            continue;
        }
        let source = fs::read_to_string(&path).unwrap();
        let expected = fs::read_to_string(path.with_extension("json")).unwrap();
        let expected: Value = serde_json::from_str(&expected).unwrap();
        let sheet = codemap_css::extract(&source, path.to_str().unwrap());
        assert_eq!(
            json!({
                "variables": sheet.variables,
                "classes": sheet.classes,
                "keyframes": sheet.keyframes,
                "imports": sheet.imports,
            }),
            expected,
            "{}",
            path.display()
        );
        cases += 1;
    }
    assert!(cases > 80, "only {cases} cases were found");
}
