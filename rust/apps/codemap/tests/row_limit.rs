//! Every recipe can be cut and shown as a whole with `row_limit`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::path::{Path, PathBuf};

use project::{Answer, codemap};
use serde_json::{Value, json};
use tempfile::TempDir;

const LIB: &str = "\
/** @deprecated */
export function old() {}
export const gone = 1;
export const Row = (props: { a: number }) => props;
";
const USE: &str = "\
import {
  old,
  Row,
  gone,
} from \"./lib\";
import { b, c } from \"./lib\";
old(); old(); old();
export const rows = [<Row a={1} />, <Row a={2} />, <Row a={3} />];
";

fn project() -> (TempDir, PathBuf) {
    let (folder, top) = project::make(true);
    let config = r#"{"clones":{"enabled":true}}"#;
    let write = json!({ "src/lib.ts": LIB, "src/use.tsx": USE, ".codemap/config.json": config });
    let step = json!({ "write": write, "commitAllAt": "2026-01-02T00:00:00Z" });
    serde_json::from_value::<project::Step>(step).unwrap().apply(&top);
    assert_eq!(codemap(&top, &["--full"]).code, Some(0));
    (folder, top)
}

fn ask(root: &Path, recipe: &str, params: &[&str]) -> (Vec<Value>, Answer) {
    let params: Vec<&str> = params.iter().flat_map(|param| ["--params", param]).collect();
    let answer = codemap(root, &[&["query", "--json", "--recipe", recipe], &*params].concat());
    assert_eq!(answer.code, Some(0), "{recipe}: {}{}", answer.out, answer.err);
    (serde_json::from_str(&answer.out).unwrap(), answer)
}

#[test]
fn every_recipe_takes_a_limit() {
    let (_folder, root) = project();
    ask_all(&root);
}

/// With so few rows, SQLite reads them in another order, and meets text that isn't
/// what a recipe looks for.
#[test]
fn every_recipe_answers_in_a_tiny_project() {
    let (_folder, root) = project::make(true);
    let code = "const old = \"19.0.0\"; export const shared = old; shared.a;\n";
    let write = json!({ "a.js": code, "b.js": code, "c.js": code });
    serde_json::from_value::<project::Step>(json!({ "write": write })).unwrap().apply(&root);
    assert_eq!(codemap(&root, &["--full"]).code, Some(0));
    ask_all(&root);
}

fn ask_all(root: &Path) {
    let catalog: Vec<Value> =
        serde_json::from_str(&codemap(root, &["recipes", "--json"]).out).unwrap();
    assert!(catalog.len() > 50, "{}", catalog.len());
    for recipe in catalog {
        let needed: Vec<String> = recipe["params"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|param| param["required"] == true)
            .map(|param| format!("{}=old", param["name"].as_str().unwrap()))
            .collect();
        let needed: Vec<&str> = needed.iter().map(String::as_str).collect();
        let id = recipe["id"].as_str().unwrap();
        let all = ask(root, id, &[&needed[..], &["row_limit=-1"]].concat()).0;
        let one = ask(root, id, &[&needed[..], &["row_limit=1"]].concat()).0;
        assert_eq!(one.len(), all.len().min(1), "{id}");
    }
}

#[test]
fn a_cut_list_says_so() {
    let (_folder, root) = project();
    for (recipe, param, total) in [
        ("find-references", "name=old", 4),
        ("find-jsx-usages", "component_name=Row", 3),
        ("unused-imports", "in_file=src/use.tsx", 2),
        ("migrate-deprecated", "symbol=old,replacement=fresh", 4),
        ("rename-preview", "old=old,new=fresh", 5),
    ] {
        let (all, whole) = ask(&root, recipe, &[param]);
        assert_eq!(all.len(), total, "{recipe}: {}", whole.out);
        assert!(!whole.err.contains(" rows. For the rest"), "{recipe}: {}", whole.err);
        let (cut, answer) = ask(&root, recipe, &[param, "row_limit=1"]);
        assert_eq!(cut, all[..1], "{recipe}");
        let words = format!(
            "{recipe} shows 1 of {total} rows. For the rest, raise the parameter row_limit (-1 for all)"
        );
        assert!(answer.err.contains(&words), "{recipe}: {}", answer.err);
    }
}

/// Half of a change can break the code.
#[test]
fn apply_takes_no_limit() {
    let (_folder, root) = project();
    let apply = |limit: &str| {
        let params = format!("in_file=src/use.tsx,row_limit={limit}");
        codemap(&root, &["apply", "unused-imports", "--params", &params, "--dry-run"])
    };
    let cut = apply("1");
    assert_eq!(cut.code, Some(1), "{}", cut.out);
    assert!(cut.err.contains("row_limit would leave out edits"), "{}", cut.err);
    let whole = apply("-1");
    assert_eq!(whole.code, Some(0), "{}{}", whole.out, whole.err);
}
