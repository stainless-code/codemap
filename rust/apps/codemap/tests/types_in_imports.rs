//! `typeof import("./page")`, also in a comment of JavaScript, uses a file as
//! `import type` does.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::Value;

fn codemap(root: &Path, args: &[&str]) -> String {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
    command.current_dir(root).env_remove("CODEMAP_ROOT").env_remove("CODEMAP_STATE_DIR");
    let output = command.args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {output:?}");
    String::from_utf8(output.stdout).unwrap()
}

fn column(root: &Path, recipe: &str, column: &str) -> Vec<Value> {
    let args = ["query", "--json", "--recipe", recipe];
    let rows: Vec<Value> = serde_json::from_str(&codemap(root, &args)).unwrap();
    rows.iter().map(|row| row[column].clone()).collect()
}

#[test]
fn a_file_that_only_types_name_has_importers() {
    for (user, import) in [
        (
            "src/user.ts",
            "declare const page: typeof import('./page');\nexport const user = page;\n",
        ),
        ("src/user.ts", "import type { Page } from './page';\nexport const user = {} as Page;\n"),
        ("src/user.js", "/** @type {import('./page').Page} */\nexport let user;\n"),
    ] {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        fs::create_dir(root.join("src")).unwrap();
        for (path, text) in [
            ("package.json", r#"{ "name": "app", "main": "src/index.ts" }"#),
            ("src/index.ts", "import { user } from './user';\nconsole.log(user);\n"),
            ("src/page.ts", "export interface Page {}\n"),
            ("src/user.test.ts", "import { user } from './user';\ntest('it', () => user);\n"),
            (user, import),
        ] {
            fs::write(root.join(path), text).unwrap();
        }

        let impact = codemap(root, &["impact", "src/page.ts"]);
        assert!(impact.contains("has direct imports in 1 file."), "{import}\n{impact}");
        let affected = codemap(root, &["affected", "src/page.ts", "--with-types"]);
        assert!(affected.contains("src/user.test.ts"), "{import}\n{affected}");
        assert_eq!(column(root, "unreached-files", "file_path"), [Value::Null; 0], "{import}");
        assert!(column(root, "fan-in", "to_path").contains(&"src/page.ts".into()), "{import}");
        // Nothing of it is there when the program runs.
        assert_eq!(column(root, "circular-imports", "file_path"), [Value::Null; 0], "{import}");
    }
}
