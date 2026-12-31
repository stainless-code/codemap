//! Mistakes that other tools made with Python, as cases for this one. The list
//! with the reports is in `rust/tasks/lessons.md`, and the numbers are its.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;

use project::codemap;
use serde_json::Value;
use tempfile::TempDir;

/// A small project, a question in SQL or a recipe, and one text for each row.
struct Lesson {
    number: u32,
    files: &'static [(&'static str, &'static str)],
    asks: &'static [(&'static str, &'static [&'static str])],
}

/// Who calls what, and where that is. `?` for a call that leads nowhere known.
const CALLS: &str = "SELECT c.caller_name || ' ' || c.callee_name || ' -> ' || coalesce(
      s.file_path || iif(s.parent_name IS NULL, ' ', ' ' || s.parent_name || '.') || s.name,
      iif(c.callee_resolution_kind = 'library', 'library', '?')
    ) AS row
  FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id ORDER BY c.file_path, c.id";
const IMPORTS: &str = "SELECT file_path || ' ' || source || ' -> '
    || coalesce(resolved_path, '?') || iif(is_type_only, ' (type)', '') AS row
  FROM imports ORDER BY file_path, id";

#[rustfmt::skip]
const LESSONS: &[Lesson] = &[
    Lesson { number: 1, files: &[
        ("pkg/__init__.py", "from .util import echo\n"),
        ("pkg/util.py", "def echo(x): pass\n"),
        ("a.py", "import pkg.util\npkg.echo('x')\npkg.util.echo('x')\n"),
    ], asks: &[(CALLS, &["<module> pkg.echo -> pkg/util.py echo", "<module> pkg.util.echo -> pkg/util.py echo"])] },
    Lesson { number: 2, files: &[
        ("a.py", "def load(): pass\n"),
        ("b.py", "def load(): pass\n"),
        ("c.py", "import a, b\ndef load(): pass\ndef run(): return b.load()\n"),
    ], asks: &[(CALLS, &["run b.load -> b.py load"]), (IMPORTS, &["c.py a -> a.py", "c.py b -> b.py"])] },
    Lesson { number: 3, files: &[
        ("app/time.py", "def sleep(): pass\n"),
        ("app/io/__init__.py", "def open(): pass\n"),
        ("web/time.ts", "export function time() {}\nexport default time;\n"),
        ("app/main.py", "import time\nimport io\nfrom web import time as other\ndef run():\n    time.sleep(1)\n    io.open()\n    other()\n"),
    ], asks: &[(CALLS, &["run time.sleep -> library", "run io.open -> library", "run other -> ?"])] },
    Lesson { number: 4, files: &[
        ("pyproject.toml", "[tool.pytest.ini_options]\npythonpath = [\"server\"]\n"),
        ("server/helpers.py", "def check(x): pass\n"),
        ("tests/test_a.py", "import helpers\nimport nowhere_known\ndef test_a(): helpers.check(1)\n"),
    ], asks: &[
        (IMPORTS, &["tests/test_a.py helpers -> server/helpers.py", "tests/test_a.py nowhere_known -> ?"]),
        (CALLS, &["test_a helpers.check -> server/helpers.py check"]),
    ] },
    Lesson { number: 5, files: &[
        ("pyproject.toml", "[tool.setuptools]\npackage-dir = {\"acme\" = \"src\"}\n"),
        ("src/storage.py", "class Base:\n    def put(self): pass\n"),
        ("run.py", "from acme.storage import Base\nclass Disk(Base):\n    def go(self): self.put()\n"),
    ], asks: &[(CALLS, &["go self.put -> src/storage.py Base.put"])] },
    Lesson { number: 6, files: &[
        ("scripts/report.py", "def load(x): pass\n"),
        ("fake/tool.py", "def go(): pass\n"),
        ("deep/er/one.py", "import sys, pathlib\nsys.path.insert(0, str(pathlib.Path(__file__).parent.parent.parent / 'scripts'))\nimport report as rp\nrp.load('x')\n"),
        ("deep/er/two.py", "import os, sys\nsys.path.append(os.path.join(os.path.dirname(__file__), '..', '..', 'scripts'))\nimport report\nreport.load('x')\n"),
        ("deep/er/three.py", "import report\nreport.load('x')\n"),
        ("tests/conftest.py", "import os, pytest\n@pytest.fixture(autouse=True)\ndef paths(monkeypatch):\n    monkeypatch.syspath_prepend(os.path.join(os.path.dirname(__file__), '..', 'fake'))\n"),
        ("tests/test_a.py", "def test_a():\n    from tool import go\n    go()\n"),
    ], asks: &[(
        "SELECT file_path || ' ' || source || ' -> ' || coalesce(resolved_path, '?') AS row FROM imports WHERE source IN ('report', 'tool') ORDER BY 1",
        &["deep/er/one.py report -> scripts/report.py", "deep/er/three.py report -> ?", "deep/er/two.py report -> scripts/report.py", "tests/test_a.py tool -> fake/tool.py"],
    )] },
    Lesson { number: 7, files: &[
        ("pkg/__init__.py", ""),
        ("pkg/a/mod.py", "import pkg.b\nfrom . import near\n"),
        ("pkg/a/near.py", ""),
        ("pkg/b.py", "from pkg.a import mod\n"),
    ], asks: &[
        (IMPORTS, &["pkg/a/mod.py pkg.b -> pkg/b.py", "pkg/a/mod.py .near -> pkg/a/near.py", "pkg/b.py pkg.a.mod -> pkg/a/mod.py"]),
        ("SELECT file_path AS row FROM module_cycles ORDER BY 1", &["pkg/a/mod.py", "pkg/b.py"]),
    ] },
    Lesson { number: 9, files: &[
        ("app/plugins.py", ""),
        ("run.py", "import importlib\na = importlib.import_module('app.plugins')\nb = importlib.import_module('.'.join(['app', a]))\n"),
    ], asks: &[("SELECT source_kind || ' ' || coalesce(resolved_path, '?') AS row FROM dynamic_imports ORDER BY id",
        &["literal app/plugins.py", "expression ?"])] },
    Lesson { number: 10, files: &[
        ("heavy.py", ""), ("light.py", ""),
        ("a.py", "import typing as t\nif t.TYPE_CHECKING:\n    import heavy\nelse:\n    import light\n"),
    ], asks: &[(IMPORTS, &["a.py typing -> ?", "a.py heavy -> heavy.py (type)", "a.py light -> light.py"])] },
    Lesson { number: 11, files: &[
        ("alpha.py", "class Client:\n    def send(self): pass\n"),
        ("beta.py", "class Client:\n    def send(self): pass\n"),
        ("a.py", "from beta import Client\nClient.send(None)\nClient()\n"),
    ], asks: &[(CALLS, &["<module> Client.send -> beta.py Client.send", "<module> Client -> beta.py Client"])] },
    Lesson { number: 13, files: &[
        ("other/errors.py", "class TimeoutError(Exception): pass\n"),
        ("a.py", "from json import *\ndef run():\n    raise TimeoutError('x')\n"),
        ("b.py", "from other.errors import *\ndef run():\n    raise TimeoutError('x')\n"),
    ], asks: &[(CALLS, &["run TimeoutError -> ?", "run TimeoutError -> other/errors.py TimeoutError"])] },
    Lesson { number: 14, files: &[
        ("models.py", "class Schema:\n    def dump(self): pass\n"),
        ("a.py", "from models import Schema\ndef test_x():\n    class Schema:\n        def dump(self): pass\n    Schema.dump(1)\ndef twice(): pass\ndef twice(x): return x\ntwice(1)\n"),
    ], asks: &[
        ("SELECT c.callee_name || ' ' || s.file_path || ':' || s.line_start AS row FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id ORDER BY c.id",
         &["Schema.dump a.py:4", "twice a.py:7"]),
    ] },
    Lesson { number: 15, files: &[
        ("a.py", "from typing import overload\n@overload\ndef parse(x: int) -> int: ...\n@overload\ndef parse(x: str) -> str: ...\ndef parse(x): return x\nparse(1)\n"),
    ], asks: &[("SELECT s.line_start AS row FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id WHERE c.callee_name = 'parse'", &["6"])] },
    Lesson { number: 16, files: &[
        ("pkg/__init__.py", "from .core import run\n__all__ = []\n"),
        ("pkg/core.py", "def run(): pass\n"),
        ("a.py", "from pkg import run\nrun()\n"),
    ], asks: &[(CALLS, &["<module> run -> pkg/core.py run"])] },
    Lesson { number: 17, files: &[
        ("util.py", "def helper(): pass\ndef p(x): pass\n"),
        ("a.py", "from util import helper, p\ndef f(helper):\n    return helper()\ndef g(polys):\n    return [p(0) for p in polys]\ndef h():\n    return helper()\n"),
    ], asks: &[(CALLS, &["f helper -> ?", "g p -> ?", "h helper -> util.py helper"])] },
    Lesson { number: 18, files: &[
        ("other.py", "def factory(): pass\n"),
        ("a.py", "class App:\n    def __init__(self, factory): self.factory = factory\n    def load(self):\n        return self.factory()\n"),
    ], asks: &[(CALLS, &["load self.factory -> ?"])] },
    Lesson { number: 19, files: &[
        ("cli.py", "def Option(x): pass\ndef Depends(x): pass\ndef get_db(): pass\nclass Db: pass\n"),
        ("a.py", "from typing import Annotated\nfrom cli import Option, Depends, get_db, Db\ndef cmd(name: str = Option('x')): ...\ndef route(db: Annotated[Db, Depends(get_db)]): ...\nsetting = Option('y')\n"),
    ], asks: &[
        (CALLS, &["cmd Option -> cli.py Option", "route Depends -> cli.py Depends", "<module> Option -> cli.py Option"]),
        ("query --recipe exported-functions-without-callers --params path_prefix=cli", &[]),
    ] },
    Lesson { number: 20, files: &[
        ("pools.py", "class Pool:\n    def get(self): pass\n"),
        ("a.py", "class S:\n    def make_pool(self): return object()\n    def run(self):\n        pool = self.make_pool()\n        pool.get()\n"),
    ], asks: &[(CALLS, &["make_pool object -> ?", "run self.make_pool -> a.py S.make_pool", "run pool.get -> ?"])] },
    Lesson { number: 21, files: &[
        ("shapes.py", "class Shape:\n    def group(self): pass\n"),
        ("a.py", "import re\nm = re.match('a', 'a')\nm.group()\n"),
    ], asks: &[(CALLS, &["<module> re.match -> library", "<module> m.group -> ?"])] },
    Lesson { number: 23, files: &[
        ("a.py", "from threading import Thread\ndef on_row(r): pass\ndef other(): pass\ndef lost(): pass\ndef go(df):\n    df.apply(on_row)\n    Thread(target=other).start()\ngo(1)\n"), ("b.py", "import a\n"),
    ], asks: &[("query --recipe exported-functions-without-callers", &["lost"])] },
    Lesson { number: 24, files: &[
        ("a.py", "from web import app, shared_task\n@app.route('/x')\ndef page(): pass\n@shared_task\ndef job(): pass\n"),
    ], asks: &[
        ("query --recipe exported-functions-without-callers", &[]),
        ("query --recipe exported-functions-without-callers --params include_uncertain=1", &["page unknown has_decorator", "job unknown has_decorator"]),
    ] },
    Lesson { number: 25, files: &[
        ("conftest.py", "import pytest\n@pytest.fixture(autouse=True)\ndef reset(): pass\ndef pytest_runtest_setup(item): pass\n"),
    ], asks: &[("query --recipe exported-functions-without-callers", &[])] },
    Lesson { number: 26, files: &[
        ("pyproject.toml", "[project.scripts]\ntool = \"pkg.cli:main\"\n[project.gui-scripts]\nui = \"pkg.ui:start\"\n"),
        ("pkg/cli.py", "def main(): pass\ndef lost(): pass\n"),
        ("pkg/ui.py", "def start(): pass\n"),
    ], asks: &[
        ("query --recipe exported-functions-without-callers", &["lost"]),
        ("query --recipe unreached-files", &[]),
    ] },
    Lesson { number: 27, files: &[
        ("a.py", "from dataclasses import dataclass\nfrom typing import Protocol\n@dataclass\nclass User:\n    name: str\nclass Log(Protocol):\n    def log(self, level: int, msg: str) -> None: ...\nUser('a')\nx: Log\n"), ("b.py", "import a\n"),
    ], asks: &[
        ("query --recipe unimported-exports", &["x no no_use_found"]),
        ("query --recipe exported-functions-without-callers", &[]),
    ] },
    Lesson { number: 28, files: &[
        ("settings.py", "MIDDLEWARE = ['app.mw.Auth']\nAPPS = ['app.shop']\n"),
        ("app/mw.py", "class Auth: pass\nclass Lost: pass\n"),
        ("app/shop/__init__.py", ""),
        ("manage.py", "import settings\n"),
    ], asks: &[
        ("query --recipe unimported-exports --params path_prefix=app/", &["Lost no no_use_found"]),
        ("query --recipe unimported-exports --params path_prefix=app/,include_uncertain=1",
         &["Lost no no_use_found", "Auth possibly named_in_text"]),
        ("query --recipe unreached-files", &[]),
    ] },
    Lesson { number: 29, files: &[
        ("pkg/__init__.py", "from .x import thing\ndef old(): pass\n__all__ = ['thing', 'old']\n"),
        ("pkg/x.py", "def thing(): pass\n"), ("use.py", "import pkg\n"),
    ], asks: &[
        ("SELECT name || ' ' || is_exported AS row FROM symbols WHERE kind = 'function' ORDER BY id", &["old 1", "thing 1"]),
        ("query --recipe unimported-exports", &["old no no_use_found"]),
    ] },
    Lesson { number: 32, files: &[
        ("helpers/db.py", "import pytest\n@pytest.fixture\ndef db_fixture(): pass\n"),
        ("tests/conftest.py", "from helpers.db import db_fixture\n"),
        ("tests/test_a.py", "def test_a(db_fixture): pass\n"),
    ], asks: &[(CALLS, &["db_fixture pytest.fixture -> library", "test_a db_fixture -> helpers/db.py db_fixture"])] },
    // 8: only the full name says which package it is, and nobody has read what is installed.
    Lesson { number: 8, files: &[
        ("google/cloud/own.py", "x = 1\n"),
        ("a.py", "from google.cloud import bigquery\nfrom google.cloud import own\n"),
    ], asks: &[(IMPORTS, &["a.py google.cloud -> ?", "a.py google.cloud.own -> google/cloud/own.py"])] },
    // 12 and 22 need the type of a parameter. The call stays open, and `impact` names it.
    Lesson { number: 12, files: &[
        ("models.py", "class Thing:\n    def visible(self): pass\n"),
        ("a.py", "from models import Thing as ThingModel\ndef f(row: ThingModel):\n    row.visible()\n"),
    ], asks: &[(CALLS, &["f row.visible -> models.py Thing.visible"])] },
    Lesson { number: 22, files: &[
        ("a.py", "class Base:\n    def step(self): ...\nclass A(Base):\n    def step(self): ...\ndef run(s: Base):\n    s.step()\n"),
    ], asks: &[(CALLS, &["run s.step -> a.py Base.step"])] },
    Lesson { number: 33, files: &[
        ("tool.py", "print(1)\n"),
        ("lost.py", "def lost(): pass\n"), ("near.py", ""),
        ("tests/test_a.py", "import subprocess, sys\nimport near\ndef test_run(): subprocess.run([sys.executable, 'tool.py'], check=True)\n"),
    ], asks: &[("query --recipe unreached-files", &["lost.py no no_use_found"])] },
    // Not in the list of others, but in OpenTelemetry: a module that a tool wrote.
    Lesson { number: 41, files: &[
        ("app/common_pb2.py", "globals()['Value'] = 1\n"),
        ("app/common_pb2.pyi", "class Value:\n    def get(self): ...\ndef lost(): ...\n"),
        ("a.py", "from app.common_pb2 import Value\nValue()\n"),
    ], asks: &[
        (CALLS, &["<module> Value -> app/common_pb2.pyi Value"] ),
        ("query --recipe unimported-exports", &[]),
    ] },
    Lesson { number: 39, files: &[
        ("scripts/entry.py", ""), ("src/main.py", ""),
    ], asks: &[("SELECT path AS row FROM files WHERE language = 'python' ORDER BY 1",
        &["scripts/entry.py", "src/main.py"])] },
];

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

/// `row`, or the name with what a list of unused things says about it.
fn rows(root: &Path, question: &str) -> Vec<String> {
    let mut words: Vec<&str> = match question.strip_prefix("query ") {
        Some(recipe) => std::iter::once("query").chain(recipe.split(' ')).collect(),
        None => vec!["query", question],
    };
    words.push("--json");
    let answer = codemap(root, &words);
    let found: Value = serde_json::from_str(&answer.out).unwrap();
    let found = found.as_array().unwrap_or_else(|| panic!("{question}: {found}"));
    let text = |value: &Value| match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    let shown = |row: &Value| {
        if !row["row"].is_null() {
            return text(&row["row"]);
        }
        let name = if row["name"].is_null() { &row["file_path"] } else { &row["name"] };
        let is_short = question.ends_with("without-callers");
        if is_short { text(name) } else { [name, &row["used"], &row["why"]].map(text).join(" ") }
    };
    found.iter().map(shown).collect()
}

/// 38: "none" and "some that nobody can follow" are different answers.
#[test]
fn no_caller_is_told_apart_from_callers_that_nobody_can_follow() {
    let (_folder, root) = project(&[
        ("a.py", "class A:\n    def save(self): pass\n    def alone(self): pass\n"),
        ("b.py", "from a import A\ndef go(x):\n    x.save()\n"),
    ]);
    let said = |name| codemap(&root, &["impact", name]).out;
    let alone = said("A.alone");
    assert!(alone.contains("codemap knows of no place that may call it."), "{alone}");
    let save = said("A.save");
    assert!(save.contains("may call it, codemap can't tell: `x.save` in b.py:3."), "{save}");
}

/// 31: a test that was edited is always in the list, whatever it imports.
#[test]
fn an_edited_test_is_affected() {
    let (_folder, root) = project(&[("tests/test_x.py", "def test_x():\n    assert False\n")]);
    let affected = codemap(&root, &["affected", "tests/test_x.py", "--json"]).out;
    assert_eq!(affected, "[{\"test_path\":\"tests/test_x.py\",\"impact_depth\":0}]\n");
}

/// <https://docs.pytest.org/en/stable/reference/reference.html#confval-python_files>
#[test]
fn the_settings_of_pytest_say_what_a_test_is() {
    let (_folder, root) = project(&[
        ("setup.cfg", "[tool:pytest]\npython_files = check_*.py\n    *_checks.py\n"),
        ("check_a.py", "import shop\ndef test_a(): shop.sell()\n"),
        ("more_checks.py", "import shop\ndef test_b(): shop.sell()\n"),
        ("other.py", "import shop\ndef test_c(): shop.sell()\n"),
        ("shop.py", "def sell(): pass\n"),
    ]);
    let affected = || codemap(&root, &["affected", "shop.py"]).out;
    assert_eq!(affected(), "check_a.py\t(depth 1)\nmore_checks.py\t(depth 1)\n");
    write(&root, "setup.cfg", "[tool:pytest]\npython_files = other.py\n");
    assert_eq!(affected(), "other.py\t(depth 1)\n");
}

#[test]
fn codemap_does_not_repeat_the_mistakes_of_others() {
    let wrong = Mutex::new(String::new());
    let open = Mutex::new(LESSONS.iter());
    thread::scope(|scope| {
        for _ in 0..6 {
            scope.spawn(|| {
                loop {
                    let next = open.lock().unwrap().next();
                    let Some(Lesson { number, files, asks }) = next else { return };
                    let (_folder, root) = project(files);
                    for (question, expected) in *asks {
                        let found = rows(&root, question);
                        if found != *expected {
                            let text = format!("{number}: {found:#?}\nshould be {expected:#?}\n");
                            wrong.lock().unwrap().push_str(&text);
                        }
                    }
                }
            });
        }
    });
    let wrong = wrong.into_inner().unwrap();
    assert!(wrong.is_empty(), "{wrong}");
}
