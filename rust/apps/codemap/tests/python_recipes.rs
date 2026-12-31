//! What each recipe answers about a project in Python. Those that
//! `python_links.rs`, `python_lessons.rs` and the known answers ask are there.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;
use std::path::Path;

use project::codemap;
use serde_json::{Value, json};

#[rustfmt::skip]
const FILES: &[(&str, &str)] = &[
    (".codemap/config.json", r#"{"python":true,"boundaries":[
        {"name":"models stay below views","from_glob":"shop/models.py","to_glob":"shop/views.py","action":"deny"}]}"#),
    ("shop/__init__.py", "from .models import Item, Order\nfrom .prices import total\n\n__all__ = ['Item', 'total']\n"),
    ("shop/models.py", "import os\nfrom typing import Protocol\n\n\nclass Base(Protocol):\n    def save(self): ...\n\n\n\
        class Item(Base):\n    def save(self):\n        from .views import page\n        return page(os.environ['SHOP_URL'], os.getenv('SHOP_KEY', ''))\n\n\n\
        class Order(Item):\n    pass\n"),
    ("shop/prices.py", "from warnings import deprecated\n\nfrom .models import Item\n\n\n\
        def total(items: list[Item]) -> int:\n    return round_up(len(items))\n\n\n\
        def round_up(x):\n    return x\n\n\n\
        @deprecated('use total')\ndef old_total(items):\n    return total(items)\n\n\n\
        def older():\n    \"\"\"Give nothing.\n\n    .. deprecated:: 2.0\n       Use total.\n    \"\"\"\n"),
    ("shop/views.py", "import importlib\n\nfrom . import prices\n\n\n\
        async def page(url, key):\n    print(url)\n    for one in url:\n        await one\n\
        \x20   try:\n        return prices.old_total([])\n    except ValueError:\n        pass\n\n\n\
        def plugin(name):\n    return importlib.import_module('shop.prices'), importlib.import_module(name)\n"),
    ("tests/test_shop.py", "import pytest\nfrom shop import total\n\n\n@pytest.mark.skip\ndef test_total():\n    assert total([]) == 0\n\n\n\
        def test_more():\n    assert total([1]) == 1\n"),
];

/// The recipe, the columns that say it, and one line for each row.
#[rustfmt::skip]
const ANSWERS: &[(&str, &[&str], &[&str])] = &[
    ("call-path --params from=page,to=round_up", &["caller_name", "callee_name"], &["page prices.old_total", "old_total total", "total round_up"]),
    ("circular-imports", &["file_path", "kind"], &["shop/models.py lazy", "shop/prices.py lazy", "shop/views.py lazy"]),
    ("deprecated-symbols", &["name", "reason", "doc_comment"], &[
        "old_total used @deprecated 'use total'",
        "older unfollowed_import Give nothing.\n\n.. deprecated:: 2.0\n   Use total.",
    ]),
    ("env-var-audit", &["env_var", "uses"], &["SHOP_KEY 1", "SHOP_URL 1"]),
    ("fan-in", &["to_path", "fan_in"], &["shop/models.py 2", "shop/prices.py 2", "shop/__init__.py 1", "shop/views.py 1"]),
    ("fan-in --params without_barrels=1", &["to_path"], &["shop/models.py", "shop/prices.py", "shop/views.py"]),
    ("fan-out --params row_limit=1", &["from_path", "deps"], &["shop/__init__.py 2"]),
    ("find-await-in-loop", &["file_path"], &["shop/views.py"]),
    ("find-barrel-files", &["file_path"], &["shop/__init__.py"]),
    ("find-by-param-type --params type_text=Item", &["file_path", "owner_name", "name"], &["shop/prices.py total items"]),
    ("find-console-calls", &["file_path"], &["shop/views.py"]),
    ("find-dynamic-imports", &["file_path", "source_text"], &["shop/views.py shop.prices", "shop/views.py name"]),
    ("find-skipped-tests", &["name"], &["test_total"]),
    ("find-swallowed-errors", &["file_path", "line_start"], &["shop/views.py 10"]),
    ("public-api --params entry=shop/__init__.py", &["name", "file_path"], &["Item shop/models.py", "total shop/prices.py"]),
    ("rule-violations", &["file_path", "matched_via"], &["shop/models.py import"]),
    ("tests-by-file", &["file_path"], &["tests/test_shop.py"]),
    ("type-ancestors --params symbol_name=Order", &["ancestor_name"], &["Item", "Base", "Protocol"]),
    ("type-descendants --params symbol_name=Base", &["descendant_name"], &["Item", "Order"]),
];

#[test]
fn every_recipe_answers_for_python_or_says_that_it_does_not() {
    let (_folder, root) = project::make(false);
    for (path, text) in FILES {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    let run = codemap(&root, &["--full"]);
    assert_eq!(run.code, Some(0), "{}", run.err);
    let mut wrong = Vec::new();
    for (question, columns, expected) in ANSWERS {
        let found = answer(&root, question, columns);
        if found != *expected {
            wrong.push(format!("{question}: {found:#?}\nshould be {expected:#?}\n"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.concat());
}

#[test]
fn commands_answer_for_python() {
    let (_folder, root) = project::make(true);
    let config = json!({ "python": true, "gates": [
        { "name": "unused", "level": "error", "recipe": "unimported-exports", "scope": "introduced" },
        { "name": "cycles", "level": "error", "recipe": "circular-imports", "scope": "introduced" },
    ] });
    let step = |step: Value| serde_json::from_value::<project::Step>(step).unwrap().apply(&root);
    let sums = "def add(a, b):\n    return a + b\n\n\ndef unused():\n    pass\n";
    step(json!({
        "write": {
            ".codemap/config.json": config.to_string(),
            ".gitignore": ".codemap/index.db*\n",
            "sums.py": sums,
            "shop.py": "import sums\ndef pay():\n    return sums.add(1, 2)\n",
        },
        "commitAllAt": "2026-01-01T00:00:00Z",
    }));
    let ask = |line: &str| codemap(&root, &line.split(' ').collect::<Vec<_>>());
    let gate = || {
        let answer: Value = serde_json::from_str(&ask("gate --base HEAD --json").out).unwrap();
        let gates = answer["gates"].as_array().unwrap().iter();
        gates.map(|gate| gate["count"].as_u64().unwrap()).collect::<Vec<_>>()
    };
    assert_eq!(gate(), [0, 0]);
    let trace: Value = serde_json::from_str(&ask("trace --from pay --to add").out).unwrap();
    assert_eq!(trace["path"][0]["file_path"], "shop.py");

    // The code of a function is found again after an edit that nobody has indexed.
    step(json!({ "write": {
        "sums.py": format!("import shop\n\n{sums}\n\ndef newer():\n    pass\n"),
    } }));
    let shown: Value = serde_json::from_str(&ask("show add --source --json").out).unwrap();
    let shown = &shown["matches"][0];
    assert_eq!(shown["source"], "def add(a, b):\n    return a + b");
    // `newer`, and `pay`, whose file nobody has imported before.
    assert_eq!(gate(), [2, 1]);
}

fn answer(root: &Path, question: &str, columns: &[&str]) -> Vec<String> {
    let line = format!("query --json --recipe {question}");
    let answer = codemap(root, &line.split(' ').collect::<Vec<_>>());
    let rows: Value = serde_json::from_str(&answer.out).unwrap();
    let Some(rows) = rows.as_array() else { return vec![rows.to_string()] };
    let text = |value: &Value| value.as_str().map_or_else(|| value.to_string(), str::to_owned);
    let shown = |row: &Value| columns.iter().map(|name| text(&row[*name])).collect::<Vec<_>>();
    rows.iter().map(|row| shown(row).join(" ")).collect()
}
