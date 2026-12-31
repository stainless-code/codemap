//! A name that nothing in the project has. The empty answer says so.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::path::{Path, PathBuf};

use project::codemap;
use serde_json::{Value, json};
use tempfile::TempDir;

const CODE: &str = "import { Component } from \"react\";
export class Base extends Component {}
export class Menu extends Base {}
export type Size = number;
export const open = () => draw();
export const draw = () => 1;
";

fn project(gates: &Value) -> (TempDir, PathBuf) {
    let (folder, top) = project::make(true);
    let config = json!({ "gates": gates }).to_string();
    let write = json!({ "src/menu.ts": CODE, ".codemap/config.json": config });
    let step = json!({ "write": write, "commitAllAt": "2026-01-02T00:00:00Z" });
    serde_json::from_value::<project::Step>(step).unwrap().apply(&top);
    (folder, top)
}

/// The number of rows, and what it says about them.
fn ask(root: &Path, recipe: &str, params: &str) -> (usize, String) {
    let answer = codemap(root, &["query", "--json", "--recipe", recipe, "--params", params]);
    let rows: Vec<Value> = serde_json::from_str(&answer.out).unwrap();
    (rows.len(), answer.err)
}

#[test]
fn an_empty_answer_tells_a_wrong_name_from_a_right_one() {
    let (_folder, root) = project(&json!([]));
    let none = |thing: &str, name: &str| {
        format!(
            "No {thing} in the index is named `{name}`, so this empty list says nothing about it. Check the name."
        )
    };
    for (recipe, params, words) in [
        ("call-path", "from=shut,to=draw", none("symbol", "shut")),
        ("call-path", "from=open,to=paint", none("symbol", "paint")),
        ("migrate-deprecated", "symbol=shut,replacement=draw", none("symbol", "shut")),
        ("type-ancestors", "symbol_name=Size", none("class or interface", "Size")),
        ("type-descendants", "symbol_name=Dish", none("class, interface or type", "Dish")),
        (
            "call-path",
            "from=draw,to=open",
            "Codemap found no way from `draw` to `open` through calls. `via=all` also follows imports between files.".to_owned(),
        ),
        (
            "call-path",
            "from=draw,to=open,via=all",
            "Codemap found no way from `draw` to `open` through calls or imports.\n".to_owned(),
        ),
    ] {
        let (rows, said) = ask(&root, recipe, params);
        assert_eq!(rows, 0, "{recipe} {params}");
        assert!(said.contains(&words), "{recipe} {params}: {said}");
    }
    for (recipe, params, count) in [
        ("call-path", "from=open,to=draw", 1),
        ("type-descendants", "symbol_name=Menu", 0),
        // Only the library has it.
        ("type-descendants", "symbol_name=Component", 1),
        ("type-ancestors", "symbol_name=Menu", 2),
        ("type-ancestors", "symbol_name=Menu,max_depth=1", 1),
    ] {
        let (rows, said) = ask(&root, recipe, params);
        assert_eq!(rows, count, "{recipe} {params}");
        assert!(!said.contains("named"), "{recipe} {params}: {said}");
    }
}

#[test]
fn a_gate_with_a_wrong_name_cannot_run() {
    let gate = |to: &str| json!({ "name": to, "level": "error", "recipe": "call-path", "params": { "from": "draw", "to": to } });
    let (_folder, root) = project(&json!([gate("open"), gate("shut")]));
    let answer = codemap(&root, &["gate"]);
    assert!(answer.out.contains("No symbol in the index is named `shut`"), "{}", answer.out);
    assert_eq!(answer.code, Some(1), "{}", answer.out);
}
