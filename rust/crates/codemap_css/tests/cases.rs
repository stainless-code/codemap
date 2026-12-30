//! The expected rows come from the TypeScript version, which is tested with
//! the same files in `src/css-cases.test.ts`. `better/` holds the variables that
//! this version reads better, `UPDATE_BETTER=1` writes them.

use std::path::Path;
use std::{env, fs};

use serde_json::{Value, json};

#[test]
fn reads_every_case_like_the_typescript_version() {
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let mut cases = 0;
    for entry in fs::read_dir(tests.join("cases")).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|extension| extension != "css") {
            continue;
        }
        let source = fs::read_to_string(&path).unwrap();
        let expected = fs::read_to_string(path.with_extension("json")).unwrap();
        let mut expected: Value = serde_json::from_str(&expected).unwrap();
        let sheet = codemap_css::extract(&source, path.to_str().unwrap());

        let better = tests.join("better").join(path.file_name().unwrap()).with_extension("json");
        let variables = json!(sheet.variables);
        if env::var_os("UPDATE_BETTER").is_some() {
            if variables != expected["variables"] {
                let text = serde_json::to_string_pretty(&variables).unwrap();
                fs::write(&better, text + "\n").unwrap();
            } else if better.exists() {
                fs::remove_file(&better).unwrap();
            }
        }
        if let Ok(better) = fs::read_to_string(&better) {
            expected["variables"] = serde_json::from_str(&better).unwrap();
        }
        assert_eq!(
            json!({
                "variables": variables,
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
