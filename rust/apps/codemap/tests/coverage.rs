//! What the command says about a report of a checkout elsewhere.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use project::{Step, codemap};
use serde_json::json;

#[test]
fn a_report_from_elsewhere_says_which_folder_is_gone() {
    let (_folder, root) = project::make(true);
    let write = |files: serde_json::Value| {
        serde_json::from_value::<Step>(json!({ "write": files })).unwrap().apply(&root);
    };
    write(json!({ "a.ts": "let a;\n", "b.ts": "let b;\n", "x/a.ts": "let c;\n" }));
    let report = |files: &[&str]| {
        let records: Vec<String> =
            files.iter().map(|file| format!("SF:{file}\nDA:1,1\nend_of_record\n")).collect();
        write(json!({ "lcov.info": records.concat() }));
    };
    assert_eq!(codemap(&root, &["--full"]).code, Some(0));

    report(&["/ci/app/a.ts", "/ci/app/b.ts"]);
    let answer = codemap(&root, &["ingest-coverage", "lcov.info"]);
    assert!(
        answer.out.contains(
            "/ci/app was dropped from the start of the paths, and 2 of 2 files are in the index"
        ),
        "{}",
        answer.out
    );

    report(&["/ci/x/a.ts"]);
    let answer = codemap(&root, &["ingest-coverage", "lcov.info"]);
    assert!(
        answer.out.contains(
            "in /ci/x (1 file is in the index), or /ci (1 file is in the index). To load them, name its folder: --strip-prefix /ci/x"
        ),
        "{}",
        answer.out
    );
    let answer =
        codemap(&root, &["ingest-coverage", "lcov.info", "--strip-prefix", "/ci", "--json"]);
    assert!(answer.out.contains(r#""stripped_prefix":"/ci""#), "{}", answer.out);
    let answer = codemap(&root, &["ingest-coverage", "lcov.info", "--strip-prefix"]);
    assert!(answer.err.contains("--strip-prefix needs a folder"), "{}", answer.err);
}
