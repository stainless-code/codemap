//! What codemap says about a project in Python: who uses what, and which tests
//! a change concerns.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;
use std::path::{Path, PathBuf};

use project::codemap;
use serde_json::Value;
use tempfile::TempDir;

/// A project with these files, and an index of them.
fn project(files: &[(&str, &str)]) -> (TempDir, PathBuf) {
    let (folder, root) = project::make(false);
    write(&root, ".codemap/config.json", r#"{"python":true}"#);
    for (path, text) in files {
        write(&root, path, text);
    }
    let run = codemap(&root, &["--full"]);
    assert_eq!(run.code, Some(0), "{}", run.err);
    (folder, root)
}

fn write(root: &Path, path: &str, text: &str) {
    let file = root.join(path);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, text).unwrap();
}

fn ask(root: &Path, question: &str) -> Value {
    let answer = codemap(root, &question.split(' ').collect::<Vec<_>>());
    serde_json::from_str(&answer.out).unwrap_or_else(|_| panic!("{}{}", answer.out, answer.err))
}

/// `file name`, in order.
fn callers(root: &Path, name: &str) -> Vec<String> {
    let answer = ask(root, &format!("impact {name} --direction up --json"));
    let found = answer["matches"].as_array().unwrap().iter();
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let mut found: Vec<String> =
        found.map(|one| format!("{} {}", text(&one["file_path"]), text(&one["name"]))).collect();
    found.sort_unstable();
    found
}

fn tests_for(root: &Path, file: &str) -> Vec<String> {
    let answer = ask(root, &format!("affected {file} --json"));
    let tests = answer.as_array().unwrap_or_else(|| panic!("{answer:#}"));
    tests.iter().map(|one| one["test_path"].as_str().unwrap().to_owned()).collect()
}

#[test]
fn an_import_leads_from_a_function_to_its_callers_and_tests() {
    let (_folder, root) = project(&[
        ("shop/__init__.py", ""),
        ("shop/price.py", "def total(items):\n    return sum(items)\n"),
        ("shop/cart.py", "from .price import total\n\ndef pay(cart):\n    return total(cart)\n"),
        ("shop/other.py", "def total():\n    return 0\n\ndef run():\n    return total()\n"),
        (
            "tests/test_cart.py",
            "from shop.cart import pay\n\ndef test_pay():\n    assert pay([1]) == 1\n",
        ),
        (
            "tests/test_other.py",
            "from shop import other\n\ndef test_run():\n    assert other.run() == 0\n",
        ),
    ]);
    assert_eq!(
        callers(&root, "total --in shop/price.py"),
        ["shop/cart.py pay", "tests/test_cart.py test_pay"]
    );
    assert_eq!(tests_for(&root, "shop/price.py"), ["tests/test_cart.py"]);
    assert_eq!(tests_for(&root, "shop/other.py"), ["tests/test_other.py"]);

    // The module moves, and one more function calls it.
    fs::remove_file(root.join("shop/price.py")).unwrap();
    write(&root, "shop/money/__init__.py", "from .sums import total\n");
    write(&root, "shop/money/sums.py", "def total(items):\n    return sum(items)\n");
    write(
        &root,
        "shop/cart.py",
        "from .money import total\n\ndef pay(cart):\n    return total(cart)\n\ndef owe(cart):\n    return -total(cart)\n",
    );
    assert_eq!(
        callers(&root, "total --in shop/money/sums.py"),
        ["shop/cart.py owe", "shop/cart.py pay", "tests/test_cart.py test_pay"]
    );
    assert_eq!(tests_for(&root, "shop/money/sums.py"), ["tests/test_cart.py"]);
}
