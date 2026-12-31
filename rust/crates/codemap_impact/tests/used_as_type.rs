//! Whoever changes a class also has to look at the code that only names it as a
//! type: `function open(shop: Shop)`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_impact::{Impact, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

fn ask(files: &[(&str, &str)], target: &str) -> Impact {
    ask_in(files, target, None)
}

fn ask_in(files: &[(&str, &str)], target: &str, in_path: Option<&str>) -> Impact {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    for (path, code) in files {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, code).unwrap();
    }
    let state = root.join(".codemap");
    fs::create_dir(&state).unwrap();
    fs::write(state.join("config.json"), r#"{ "python": true }"#).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let index = open_current(&config, &need, &mut |_| ()).unwrap();
    let question = ImpactQuestion { target, in_path, ..ImpactQuestion::default() };
    find_impact(&index.db, Some(&config), &question).unwrap()
}

/// `b.ts:3`, and `b.ts:4 as type`
fn uses(impact: &Impact) -> Vec<String> {
    let uses = impact.matches.iter().filter(|row| row.code.is_some());
    uses.map(|row| {
        let mark = if row.as_type { " as type" } else { "" };
        format!("{}:{}{mark}", row.file_path, row.line_start.unwrap())
    })
    .collect()
}

const SHOP: (&str, &str) = ("shop.ts", "export class Shop { name = \"\" }\n");

#[test]
fn a_class_that_types_name() {
    let user = "import { Shop } from \"./shop\";
import * as all from \"./shop\";
export function open(shop: Shop, others: Shop[]) {}
export const first: Shop = new Shop();
export class Kiosk extends Shop {}
export const classes = [Shop];
export let last: all.Shop;
";
    let impact = ask(&[SHOP, ("b.ts", user)], "Shop");
    // Line 4 is the one of a caller, and line 5 is in the list of subclasses.
    assert_eq!(uses(&impact), ["b.ts:6", "b.ts:3 as type", "b.ts:7 as type"]);
    assert_eq!(
        impact.answer,
        "`Shop` has 1 direct caller in 1 file. It is used without a call in 3 lines of 1 file. \
         2 of these lines only have it as a type. Classes and interfaces: 1 extends it."
    );
    assert_eq!(impact.summary.uses_without_call, Some(3));
    assert_eq!(impact.summary.uses_as_type, Some(2));
}

#[test]
fn a_class_that_only_types_name() {
    let user = "import type { Shop } from \"./shop\";\nexport function open(shop: Shop) {}\n";
    let impact = ask(&[SHOP, ("b.ts", user)], "Shop");
    assert_eq!(uses(&impact), ["b.ts:2 as type"]);
    assert_eq!(
        impact.answer,
        "`Shop` has no direct caller. It is used without a call in 1 line of 1 file, \
         only as a type."
    );
}

#[test]
fn annotations_of_python() {
    let files = [
        ("shop.py", "class Shop: pass\nShops = list[Shop]\n"),
        (
            "b.py",
            "import shop
from shop import Shop, Shops
def open(one: Shop, two: \"Shop\") -> shop.Shop: pass
def close(all: Shops): pass
kinds = [Shop]
",
        ),
    ];
    let impact = ask(&files, "Shop");
    assert_eq!(uses(&impact), ["shop.py:2", "b.py:5", "b.py:3 as type"]);
    let impact = ask(&files, "Shops");
    assert_eq!(uses(&impact), ["b.py:4 as type"]);
    assert_eq!(
        impact.answer,
        "`Shops` is a variable, and codemap knows of no call of it. It is used without a call \
         in 1 line of 1 file, only as a type."
    );
}

#[test]
fn a_method_that_the_body_of_its_class_names() {
    let shop = "class Shop:
    def _items(self): pass
    items = everything = _items
    def close(self): pass
";
    let impact = ask(&[("shop.py", shop)], "Shop._items");
    assert_eq!(uses(&impact), ["shop.py:3"]);
    assert_eq!(
        impact.answer,
        "`Shop._items` has no direct caller. It is used without a call in 1 line of 1 file."
    );
}

#[test]
fn a_script_without_an_ending_is_a_file() {
    let script = "#!/usr/bin/env python3\ndef build(): pass\nbuild()\n";
    let files = [("bin/release", script), ("other.py", "def build(): pass\n")];
    for path in ["bin/release", "bin", "bin/", "release"] {
        let impact = ask_in(&files, "build", Some(path));
        assert_eq!(impact.target.matched_in, ["bin/release"], "{path}");
    }
}

#[test]
fn a_function_and_a_method_with_one_name() {
    let both = "def load(x): pass
class Shop:
    def load(self): pass
    def go(self): self.load()
";
    let impact = ask(&[("shop.py", both)], "load");
    let start = "shop.py has `load` and `Shop.load`, and this covers all of them. \
         `impact Shop.load` asks for that one alone. `load` has 1 direct caller in 1 file.";
    assert!(impact.answer.starts_with(start), "{}", impact.answer);
    let impact = ask(&[("shop.py", both)], "Shop.load");
    assert!(impact.answer.starts_with("`Shop.load` has 1 direct caller"), "{}", impact.answer);
    let class = ("shop.ts", "export class Shop { constructor() {} }\nnew Shop();\n");
    let impact = ask(&[class], "Shop");
    assert!(impact.answer.starts_with("`Shop` has 1 direct caller"), "{}", impact.answer);
}
