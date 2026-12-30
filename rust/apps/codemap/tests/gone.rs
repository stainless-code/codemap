//! `affected` for a file that is deleted while another one of its name stays.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use project::codemap;
use serde_json::json;

fn tests_for(gone: &str, stays: &str) -> String {
    let (_folder, top) = project::make(true);
    let before = json!({
        "write": {
            "src/a.ts": "export const a = 1;\n",
            stays: "",
            "src/b.ts": "import { a } from './a';\nexport const b = a;\n",
            "src/b.test.ts": "import { b } from './b';\ntest('b', () => { b; });\n",
        },
        "commitAllAt": "2026-01-02T00:00:00Z",
    });
    let step = |value| serde_json::from_value::<project::Step>(value).unwrap();
    step(before).apply(&top);
    assert_eq!(codemap(&top, &["--full"]).code, Some(0));
    step(json!({ "delete": [gone] })).apply(&top);
    let answer = codemap(&top, &["affected", gone]);
    assert_eq!(answer.code, Some(0), "{}", answer.err);
    answer.out
}

/// `./a` meant the deleted file, whatever a bundler would take now.
#[test]
fn its_tests_are_found_beside_a_stylesheet_or_data() {
    for stays in ["src/c.ts", "src/a.css", "src/a.json", "src/a.scss"] {
        assert_eq!(tests_for("src/a.ts", stays), "src/b.test.ts\t(depth 2)\n", "{stays}");
    }
}
