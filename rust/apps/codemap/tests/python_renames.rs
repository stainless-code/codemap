//! `codemap rename` for Python. Python itself is the judge: a program has to print the
//! same after a rename.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod compiled;

use std::process::Command;

use compiled::{Project, text};
use serde_json::Value;

const SETTING: (&str, &str) = (".codemap/config.json", "{ \"python\": true }\n");

fn project(files: &[(&str, &str)]) -> Project {
    Project::new(&[&[SETTING], files].concat())
}

/// What `main.py` prints. Nothing without Python.
fn printed(project: &Project) -> Option<String> {
    let mut python = Command::new(if cfg!(windows) { "python" } else { "python3" });
    let python = python.args(["-B", "main.py"]).current_dir(&project.root);
    python.output().ok().map(|output| text(&output))
}

fn renamed(project: &Project, args: &[&str]) -> Value {
    let before = printed(project);
    let answer = project.json(&[&["rename", "--yes", "--json"], args].concat());
    assert_eq!(answer["applied"], true, "{answer}");
    assert_eq!(printed(project), before);
    answer
}

fn refuses(project: &Project, args: &[&str]) -> String {
    let files = project.files();
    let answer = project.json(&[&["rename", "--yes", "--json"], args].concat());
    assert_eq!(project.files(), files, "{answer}");
    answer["error"].as_str().unwrap().strip_prefix("codemap rename: ").unwrap().to_owned()
}

/// `file:line reason` of what is left alone.
fn left_alone(answer: &Value) -> Vec<String> {
    let left = answer["skipped_uses"].as_array().into_iter().flatten();
    left.map(|it| {
        let reason = it["reason"].as_str().unwrap_or_default();
        format!("{}:{} {reason}", it["file_path"].as_str().unwrap(), it["line_start"])
    })
    .collect()
}

#[test]
fn a_name_is_followed_through_every_way_of_an_import() {
    let project = project(&[
        (
            "app/__init__.py",
            "from .tools import save\nfrom . import tools\n\n__all__ = [\"save\"]\n",
        ),
        (
            "app/tools.py",
            "from __future__ import annotations\n\n__all__ = ['save', \"other\"]\n\n\ndef save(x: int, again: save | None = None) -> str:\n    \"\"\"save it\"\"\"\n    return f\"{save.__name__[:0]}{x}\"\n\n\ndef other(save):\n    return save\n\n\nclass Box:\n    save = save\n\n    def put(self):\n        self.save = 1\n        return save(2)\n",
        ),
        ("app/star.py", "from .tools import *\n\n\ndef go():\n    return save(3)\n"),
        ("app/again.py", "from app.star import save as own, go\n\nsave = own\n"),
        (
            "main.py",
            "import app.tools\nimport app.tools as t\nfrom app import tools, save\nfrom app.tools import (\n    save as s,\n    other,  # both\n)\nfrom app.again import go\n\nprint(save(1), s(1), t.save(1), tools.save(1), app.tools.save(1), app.save(1), go())\n\n\ndef late():\n    from app.tools import save\n\n    return save(4)\n\n\ndef own(save):\n    return save\n\n\nprint(late(), own(5), other(save=6), app.tools.Box().put())\n",
        ),
    ]);
    let answer = renamed(&project, &["save", "store", "--define-in", "app/tools.py"]);
    assert_eq!(left_alone(&answer), [""; 0]);
    assert_eq!(
        project.read("app/__init__.py"),
        "from .tools import store\nfrom . import tools\n\n__all__ = [\"store\"]\n"
    );
    assert_eq!(
        project.read("app/tools.py"),
        "from __future__ import annotations\n\n__all__ = ['store', \"other\"]\n\n\ndef store(x: int, again: store | None = None) -> str:\n    \"\"\"save it\"\"\"\n    return f\"{store.__name__[:0]}{x}\"\n\n\ndef other(save):\n    return save\n\n\nclass Box:\n    save = store\n\n    def put(self):\n        self.save = 1\n        return store(2)\n"
    );
    assert_eq!(
        project.read("app/again.py"),
        "from app.star import store as own, go\n\nsave = own\n"
    );
    assert_eq!(
        project.read("main.py"),
        "import app.tools\nimport app.tools as t\nfrom app import tools, store\nfrom app.tools import (\n    store as s,\n    other,  # both\n)\nfrom app.again import go\n\nprint(store(1), s(1), t.store(1), tools.store(1), app.tools.store(1), app.store(1), go())\n\n\ndef late():\n    from app.tools import store\n\n    return store(4)\n\n\ndef own(save):\n    return save\n\n\nprint(late(), own(5), other(save=6), app.tools.Box().put())\n"
    );
}

#[test]
fn a_package_hands_a_name_on_without_writing_it() {
    let project = project(&[
        ("forms/__init__.py", "from forms.fields import *\n"),
        ("forms/fields.py", "__all__ = (\"Field\",)\n\n\nclass Field:\n    pass\n"),
        ("main.py", "import forms\nfrom forms import Field\n\nprint(Field is forms.Field)\n"),
    ]);
    renamed(&project, &["Field", "Input"]);
    assert_eq!(
        project.read("main.py"),
        "import forms\nfrom forms import Input\n\nprint(Input is forms.Input)\n"
    );
}

#[test]
fn something_else_that_takes_the_place_keeps_its_name() {
    let project = project(&[
        ("fast.py", "def load():\n    return 1\n"),
        (
            "main.py",
            "try:\n    from fast import load\nexcept ImportError:\n    from json import load\n\nprint(load())\n",
        ),
    ]);
    renamed(&project, &["load", "read", "--define-in", "fast.py"]);
    assert_eq!(
        project.read("main.py"),
        "try:\n    from fast import read\nexcept ImportError:\n    from json import load as read\n\nprint(read())\n"
    );
}

#[test]
fn a_name_that_means_something_already_is_refused() {
    let files = [
        ("app/__init__.py", "from .a import one\n"),
        ("app/a.py", "def one():\n    return 1\n\n\ntwo = 2\n"),
        ("app/three.py", ""),
        ("b.py", "from app.a import one\n\n\ndef f(four):\n    return one() + four\n"),
        ("c.py", "from app.a import *\n\nfive = 5\n"),
        ("main.py", "from app import one\n\nprint(one(), max(1, 2))\n"),
    ];
    let project = project(&files);
    let taken = |new_name: &str, place: &str| {
        assert_eq!(
            refuses(&project, &["one", new_name]),
            format!(
                "\"{new_name}\" is already used at {place}, so the rename would change what the code means. Choose another name."
            )
        );
    };
    taken("two", "app/a.py:5");
    taken("max", "main.py:3");
    taken("five", "c.py:3");
    taken("four", "b.py:5");
    assert_eq!(
        refuses(&project, &["one", "three"]),
        "app/__init__.py would have the name \"three\", which is the module app/three.py too. Choose another name."
    );
    for (new_name, reason) in [
        ("class", "\"class\" is a reserved word."),
        ("a-b", "\"a-b\" is not a valid name."),
        ("one", "\"one\" is already the name."),
        (
            "__one",
            "a class would read \"__one\" as a name of its own, because it starts with two underscores.",
        ),
    ] {
        assert_eq!(refuses(&project, &["one", new_name]), reason);
    }
}

#[test]
fn what_nobody_can_follow_is_refused() {
    let project = project(&[
        ("a.py", "def run():\n    return 1\n\n\nclass Job:\n    def start(self):\n        pass\n"),
        ("b.py", "def run():\n    return 2\n"),
        (
            "conftest.py",
            "import pytest\n\n\n@pytest.fixture(name=\"db\")\ndef db():\n    return 1\n\n\ndef pytest_configure():\n    pass\n",
        ),
        ("main.py", "print(1)\n"),
        ("broken.py", "def half(:\n    pass\n"),
    ]);
    for (old_name, reason) in [
        (
            "run",
            "\"run\" is defined more than once: a.py:1 (function), b.py:1 (function). Say which one with --define-in <file>.",
        ),
        (
            "start",
            "a.py:6 is a method of Job. codemap can't find every use of a class member, so it does not rename it.",
        ),
        (
            "db",
            "conftest.py:5 is a fixture of pytest with another name for tests, which codemap doesn't change.",
        ),
        ("pytest_configure", "pytest looks for \"pytest_configure\" by this name."),
        (
            "Job",
            "in Python, no files can be left out. Run it without --in-file, include_tests and include_re_exports.",
        ),
        (
            "half",
            "broken.py has a syntax error or can't be read. Fix it first, codemap can't see everything in that file.",
        ),
    ] {
        let more = if old_name == "Job" { &["--in-file", "a.py"][..] } else { &[] };
        assert_eq!(refuses(&project, &[&[old_name, "other"], more].concat()), reason);
    }
}

#[test]
fn places_that_only_a_person_can_judge_are_named() {
    let project = project(&[
        ("pyproject.toml", "[project.scripts]\nserve = \"app.jobs:clean\"\n"),
        ("app/__init__.py", ""),
        (
            "app/jobs.py",
            "\"\"\"\n>>> clean()\n1\n\"\"\"\n\n\ndef clean():\n    return 1\n\n\ndef find(name):\n    return globals()[name]\n",
        ),
        (
            "tests/test_jobs.py",
            "from unittest.mock import patch\n\nfrom app import jobs\n\n\ndef test_it():\n    with patch(\"app.jobs.clean\"):\n        jobs.clean()\n    with patch.object(jobs, \"clean\"):\n        jobs.clean()\n",
        ),
        ("broken.py", "from app.jobs import clean\n\nclean(\n"),
        ("other.py", "def go(options):\n    return options[\"clean\"]\n"),
        (
            "main.py",
            "import importlib\n\nmodule = importlib.import_module(\"app.jobs\")\nprint(getattr(module, \"find\") is not None)\n",
        ),
        ("late.py", "import importlib\n\nimportlib.import_module(\"app.jobs\").clean()\n"),
    ]);
    let answer = renamed(&project, &["clean", "tidy", "--define-in", "app/jobs.py"]);
    assert_eq!(
        left_alone(&answer),
        [
            "app/jobs.py:2 an example in a text uses it",
            "app/jobs.py:12 the code puts together which of its names it takes",
            "broken.py:1 the file has a syntax error",
            "late.py:3 the file loads the module by its name",
            "pyproject.toml:2 it names it with its module",
            "tests/test_jobs.py:7 a text names it with its module",
            "tests/test_jobs.py:9 a text has the name",
        ]
    );
    assert!(project.read("tests/test_jobs.py").contains("\n        jobs.tidy()\n"));
}

#[test]
fn a_function_in_a_function_and_the_types_of_a_module_follow_too() {
    let project = project(&[
        ("lib.py", "def size(x):\n    return x\n"),
        ("lib.pyi", "def size(x: int) -> int: ...\n"),
        (
            "main.py",
            "from lib import size\n\n\ndef outer():\n    def inner():\n        return 1\n\n    return inner() + size(1)\n\n\ndef inner():\n    return 5\n\n\nprint(outer(), inner())\n",
        ),
    ]);
    renamed(&project, &["size", "length"]);
    assert_eq!(project.read("lib.pyi"), "def length(x: int) -> int: ...\n");
    let two = refuses(&project, &["inner", "deep"]);
    assert!(
        two.contains(
            "main.py:5 (function), main.py:11 (function). Say which one with --define-line"
        ),
        "{two}"
    );
    renamed(&project, &["inner", "deep", "--define-in", "main.py", "--define-line", "5"]);
    assert!(
        project.read("main.py").contains("    def deep():\n        return 1\n\n    return deep()")
    );
    assert!(
        project
            .read("main.py")
            .ends_with("def inner():\n    return 5\n\n\nprint(outer(), inner())\n")
    );
}

#[test]
fn a_name_is_also_changed_where_only_type_checkers_read_it() {
    let project = project(&[
        (
            "a.py",
            "import typing as t\n\nItem = t.TypeVar(\"Item\", bound=int)\n\n\ndef one(x):\n    # type: (Item) -> list[Item]\n    return [x]\n",
        ),
        ("main.py", "import a\n\nprint(a.one(1))\n"),
    ]);
    let answer = renamed(&project, &["Item", "Number"]);
    assert_eq!(left_alone(&answer), [""; 0]);
    assert_eq!(
        project.read("a.py"),
        "import typing as t\n\nNumber = t.TypeVar(\"Number\", bound=int)\n\n\ndef one(x):\n    # type: (Number) -> list[Number]\n    return [x]\n"
    );
}

#[test]
fn a_fixture_is_followed_to_the_tests_that_get_it() {
    let project = project(&[
        (
            "tests/conftest.py",
            "import pytest\n\n\n@pytest.fixture\ndef db():\n    return {}\n\n\n@pytest.fixture\ndef user(db):\n    db[\"user\"] = 1\n    return db\n",
        ),
        (
            "tests/test_a.py",
            "import pytest\n\n\ndef test_a(db, user):\n    def inner():\n        return db\n\n    assert inner() is db, [db for db in user]\n    call(db=db, name=\"db\")\n\n\n@pytest.mark.usefixtures(\"db\")\ndef test_b(request):\n    db = request.getfixturevalue(\"db\")\n    assert db\n\n\n@pytest.mark.parametrize(\"db\", [1])\ndef test_c(db):\n    assert db\n",
        ),
        (
            "tests/own/test_b.py",
            "import pytest\n\n\n@pytest.fixture\ndef own(db):\n    return [db]\n\n\ndef test_d(own):\n    assert own\n\n\ndef test_e(tmp_path, engine=1):\n    assert tmp_path\n",
        ),
        (
            "tests/test_d.py",
            "NAMES = [\"db\"]\n\n\ndef test_g(request):\n    assert request.getfixturevalue(NAMES[0])\n",
        ),
        ("other/test_c.py", "def test_f(db):\n    assert db\n"),
        ("main.py", "print(1)\n"),
    ]);
    let define_in = ["--define-in", "tests/conftest.py"];
    for (new_name, reason) in [
        ("user", "tests/conftest.py:10 has a fixture \"user\" already. Choose another name."),
        (
            "tmp_path",
            "tests/own/test_b.py:13 has a fixture \"tmp_path\" already. Choose another name.",
        ),
        (
            "inner",
            "\"inner\" is already used at tests/test_a.py:5, so the rename would change what the code means. Choose another name.",
        ),
    ] {
        assert_eq!(refuses(&project, &[&["db", new_name], &define_in[..]].concat()), reason);
    }
    let answer = renamed(&project, &[&["db", "store"], &define_in[..]].concat());
    assert_eq!(
        left_alone(&answer),
        [
            "tests/test_a.py:18 a text has the name",
            "tests/test_d.py:1 a text has the name",
            "other/test_c.py:1 codemap doesn't know which fixture this is"
        ]
    );
    assert_eq!(
        project.read("tests/conftest.py"),
        "import pytest\n\n\n@pytest.fixture\ndef store():\n    return {}\n\n\n@pytest.fixture\ndef user(store):\n    store[\"user\"] = 1\n    return store\n"
    );
    assert_eq!(
        project.read("tests/test_a.py"),
        "import pytest\n\n\ndef test_a(store, user):\n    def inner():\n        return store\n\n    assert inner() is store, [db for db in user]\n    call(db=store, name=\"db\")\n\n\n@pytest.mark.usefixtures(\"store\")\ndef test_b(request):\n    db = request.getfixturevalue(\"store\")\n    assert db\n\n\n@pytest.mark.parametrize(\"db\", [1])\ndef test_c(db):\n    assert db\n"
    );
    assert_eq!(
        project.read("tests/own/test_b.py"),
        "import pytest\n\n\n@pytest.fixture\ndef own(store):\n    return [store]\n\n\ndef test_d(own):\n    assert own\n\n\ndef test_e(tmp_path, engine=1):\n    assert tmp_path\n"
    );
    // Its tests would get the one above.
    project.write(
        "tests/own/conftest.py",
        "import pytest\n\n\n@pytest.fixture\ndef store():\n    return 2\n",
    );
    assert_eq!(
        refuses(&project, &["store", "shelf", "--define-in", "tests/own/conftest.py"]),
        "tests/conftest.py:5 is another fixture \"store\", and some tests would get it instead. codemap can't rename one of them alone."
    );
}
