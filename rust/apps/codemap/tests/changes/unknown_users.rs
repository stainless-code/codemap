//! `affected` for files of which nobody knows who uses them. "No test" would be a
//! wrong answer that looks right.

use serde_json::{Value, json};

use crate::repository::Project;

const FILES: [(&str, &str); 12] = [
    (".codemap/config.json", "{ \"python\": false }"),
    ("store/Store.java", "class Store { int get() { return 1; } }\n"),
    ("store/StoreTest.java", "class StoreTest { @Test void gets() { new Store().get(); } }\n"),
    ("app/svc.py", "def send(): ...\n"),
    ("app/test_svc.py", "from app.svc import send\n\ndef test_send():\n    send()\n"),
    ("src/schema.graphql", "type Query { a: Int }\n"),
    ("Dockerfile", "FROM scratch\n"),
    ("src/data.json", "{ \"a\": 1 }\n"),
    ("src/logo.svg", "<svg/>\n"),
    ("src/a.ts", "export const a = 1;\n"),
    ("src/alone.ts", "export const b = 1;\n"),
    (
        "src/a.test.ts",
        "import { a } from \"./a\";\nimport data from \"./data.json\";\nimport logo from \"./logo.svg\";\ntest(\"a\", () => [a, data, logo]);\n",
    ),
];

/// The whole answer about these paths.
fn ask(project: &Project, paths: &[&str]) -> Value {
    let args = [&["affected"], paths, &["--json", "--with-summary"]].concat();
    serde_json::from_str(&project.codemap(&args).out).unwrap()
}

#[test]
fn nobody_knows_the_tests_of_a_file_that_isnt_followed() {
    let project = Project::new(&FILES);
    for path in ["store/Store.java", "app/svc.py", "src/schema.graphql", "Dockerfile", "store"] {
        let found = ask(&project, &[path]);
        assert_eq!(
            found["answer"],
            format!(
                "Codemap can't tell which tests concern `{path}`: it only follows imports in TypeScript and JavaScript, and none of them leads there."
            )
        );
        assert_eq!(found["matches"], json!([]));
        assert_eq!(found["summary"]["terminated_by"], "unfollowed", "{path}");
        assert_eq!(found["summary"]["unfollowed_files"], json!([path]));
    }
}

#[test]
fn an_import_makes_any_file_known() {
    let project = Project::new(&FILES);
    for path in ["src/data.json", "src/logo.svg", "src/a.ts"] {
        let found = ask(&project, &[path]);
        assert_eq!(found["matches"][0]["test_path"], "src/a.test.ts", "{path}");
        assert_eq!(found["summary"]["terminated_by"], "exhausted", "{path}");
    }
    let found = ask(&project, &["src/alone.ts"]);
    assert_eq!(
        found["answer"],
        "No test file imports `src/alone.ts`, directly or through other files."
    );
    assert_eq!(found["summary"]["terminated_by"], "exhausted");
}

#[test]
fn a_list_of_tests_names_the_files_that_it_doesnt_cover() {
    let project = Project::new(&FILES);
    let found = ask(&project, &["src/a.ts", "store/Store.java", "Dockerfile"]);
    assert_eq!(found["matches"][0]["test_path"], "src/a.test.ts");
    assert_eq!(found["summary"]["terminated_by"], "unfollowed");
    assert_eq!(found["summary"]["unfollowed_files"], json!(["store/Store.java", "Dockerfile"]));
    let notes = project.codemap(&["affected", "src/a.ts", "Dockerfile"]).notes;
    let expected = "codemap only follows imports in TypeScript and JavaScript, and none of them leads to `Dockerfile`, so tests that concern it may be missing.";
    assert!(notes.contains(expected), "{notes}");
}

#[test]
fn python_is_followed_once_it_is_switched_on() {
    let project = Project::new(&FILES);
    project.write(&[(".codemap/config.json", "{ \"python\": true }")]);
    let found = ask(&project, &["app/svc.py"]);
    assert_eq!(found["matches"][0]["test_path"], "app/test_svc.py");
    assert_eq!(found["summary"]["terminated_by"], "exhausted");
    let answer = ask(&project, &["store/Store.java"])["answer"].to_string();
    assert!(answer.contains("in TypeScript, JavaScript and Python, and none"), "{answer}");
}

#[test]
fn a_folder_stands_for_its_files() {
    let project = Project::new(&FILES);
    let found = ask(&project, &["src/"]);
    assert_eq!(found["matches"][0]["test_path"], "src/a.test.ts");
    assert_eq!(
        found["summary"]["warnings"][0],
        "codemap affected: this counts 4 files in `src`. The index has no other files there."
    );
}
