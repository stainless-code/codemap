//! What codemap says about a project in Python: who uses what, and which tests
//! a change concerns.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;

use project::codemap;
use serde_json::{Value, json};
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
    let before = ["shop/cart.py", "shop/price.py"].map(|path| root.join(path));
    let texts = before.each_ref().map(|path| fs::read(path).unwrap());
    fs::remove_file(&before[1]).unwrap();
    assert_eq!(tests_for(&root, "shop/price.py"), ["tests/test_cart.py"]);
    write(
        &root,
        "shop/cart.py",
        "from . import price\n\ndef pay(cart):\n    return price.total(cart)\n",
    );
    assert_eq!(tests_for(&root, "shop/price.py"), ["tests/test_cart.py"]);
    write(
        &root,
        "shop/cart.py",
        "import shop.price\n\ndef pay(cart):\n    return shop.price.total(cart)\n",
    );
    assert_eq!(tests_for(&root, "shop/price.py"), ["tests/test_cart.py"]);
    assert_eq!(tests_for(&root, "shop/pric.py"), [""; 0]);
    for (path, text) in before.iter().zip(texts) {
        fs::write(path, text).unwrap();
    }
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

/// `file kind`, in order.
fn cycles(root: &Path) -> Vec<String> {
    let answer = ask(root, "query --json --recipe circular-imports --params include_type_only=1");
    let mut found: Vec<String> = answer
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            format!("{} {}", row["file_path"].as_str().unwrap(), row["kind"].as_str().unwrap())
        })
        .collect();
    found.sort_unstable();
    found
}

#[test]
fn a_cycle_is_only_as_strong_as_its_weakest_import() {
    let (_folder, root) = project(&[
        ("a.py", "import b\n"),
        ("b.py", "import a\n"),
        ("c.py", "import d\n"),
        ("d.py", "def f():\n    import c\n    return c\n"),
        ("e.py", "import f\n"),
        ("f.py", "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import e\n"),
        ("i/__init__.py", "import i.j\n"),
        ("i/j.py", "import i.k\ndef f(x: 'i.K'): pass\n"),
        ("i/k.py", ""),
        ("i/__init__.py", "import i.j\n"),
        ("i/j.py", "import i.k\ndef f(x: 'i.K'): pass\n"),
        ("i/k.py", ""),
        ("g.py", "import h\n"),
        (
            "h.py",
            "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import g\ndef f():\n    import g\n",
        ),
    ]);
    let expected = [
        "a.py static",
        "b.py static",
        "c.py lazy",
        "d.py lazy",
        "e.py type",
        "f.py type",
        "g.py lazy",
        "h.py lazy",
        "i/__init__.py type",
        "i/j.py type",
    ];
    assert_eq!(cycles(&root), expected);
    write(&root, "b.py", "def f():\n    import a\n");
    assert_eq!(cycles(&root)[..2], ["a.py lazy", "b.py lazy"]);
}

#[test]
fn a_folder_that_the_settings_add_counts_for_all() {
    let settings = "import os, sys\nBASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))\nsys.path.append(os.path.join(BASE, 'apps'))\n";
    let (_folder, root) = project(&[
        ("settings/common.py", settings),
        ("apps/__init__.py", ""),
        ("apps/shop/__init__.py", ""),
        ("apps/shop/tools.py", "def scale():\n    pass\n"),
        ("apps/jobs/__init__.py", ""),
        ("apps/jobs/run.py", "from shop import tools as t\ndef go():\n    t.scale()\n"),
    ]);
    assert_eq!(callers(&root, "scale"), ["apps/jobs/run.py go"]);
    write(&root, "settings/common.py", "import sys\n");
    assert_eq!(callers(&root, "scale"), [""; 0]);
    write(&root, "settings/common.py", settings);
    assert_eq!(callers(&root, "scale"), ["apps/jobs/run.py go"]);
}

/// `server/server.py` is started, and nothing says so.
#[test]
fn a_module_is_found_from_the_folder_where_a_program_starts() {
    let user = "from utils.engine import make\nimport redis\ndef run():\n    make()\n    redis.connect()\n";
    let (_folder, root) = project(&[
        ("server/server.py", "from utils.run import run\nrun()\n"),
        ("server/utils/run.py", user),
        ("server/utils/engine.py", "def make():\n    pass\n"),
        // Of `src`, all folders are packages.
        ("src/tool/proto/redis/__init__.py", "def connect():\n    pass\n"),
        ("src/tool/proto/redis/use.py", "import redis\ndef more():\n    redis.connect()\n"),
        ("pyproject.toml", "[tool.setuptools.packages.find]\nwhere = [\"src\"]\n"),
        // A package around the file is no such folder.
        ("lib/__init__.py", ""),
        ("lib/redis.py", "def connect():\n    pass\n"),
        ("lib/deep/__init__.py", ""),
        ("lib/deep/use.py", "import redis\ndef go():\n    redis.connect()\n"),
    ]);
    assert_eq!(callers(&root, "make"), ["server/server.py <module>", "server/utils/run.py run"]);
    assert_eq!(callers(&root, "connect"), [""; 0]);
}

/// `shop.b` gets the name back from the package that takes everything from it.
#[test]
fn a_circle_of_stars_does_not_hide_a_name() {
    let (_folder, root) = project(&[
        ("shop/__init__.py", "from .a import *\nfrom .b import *\n"),
        ("shop/a.py", "def pay():\n    pass\n"),
        ("shop/b.py", "from shop import pay\nfrom shop import lost\ndef sell():\n    pay()\n"),
        ("use.py", "from shop import pay, lost\ndef go():\n    pay()\n    lost()\n"),
    ]);
    assert_eq!(callers(&root, "pay"), ["shop/b.py sell", "use.py go"]);
}

/// Another class can have the member before the one of the project.
#[test]
fn a_member_is_found_in_the_order_of_python() {
    let code = "import unittest
from typing import Generic, TypeVar
from nets import Module
T = TypeVar('T')
class Mixin:
    def setUp(self): pass
    def make(self): pass
class Outside(unittest.TestCase, Mixin):
    def test_a(self):
        self.setUp()
        self.make()
class Super(Module, Mixin):
    def make(self):
        super().make()
class Own(Mixin, Module):
    def test_b(self):
        self.setUp()
class Typed(Generic[T], Mixin):
    def test_c(self):
        self.setUp()
class Above(Super):
    def test_d(self):
        self.setUp()
def by_type(one: Outside, other: Own):
    one.setUp()
    other.setUp()
class A:
    def run(self): pass
class B(A): pass
class C(A):
    def run(self): pass
class D(B, C):
    def go(self):
        self.run()
";
    let (_folder, root) = project(&[("a.py", code)]);
    let calls =
        "SELECT c.caller_name || ' ' || c.callee_name || ' ' || ifnull(s.parent_name, '?') AS row
        FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
        WHERE c.callee_name GLOB '*.*' ORDER BY c.line_start";
    let expected = [
        "test_a self.setUp ?",
        "test_a self.make Mixin",
        "make super().make ?",
        "test_b self.setUp Mixin",
        "test_c self.setUp Mixin",
        "test_d self.setUp ?",
        "by_type one.setUp ?",
        "by_type other.setUp Mixin",
        "go self.run C",
    ];
    let found = codemap(&root, &["query", "--json", calls]).out;
    let found: Vec<Value> = serde_json::from_str(&found).unwrap();
    let found: Vec<&str> = found.iter().map(|row| row["row"].as_str().unwrap()).collect();
    assert_eq!(found, expected);
    let said = codemap(&root, &["impact", "Mixin.setUp", "--in", "a.py"]).out;
    for line in ["a.py:10", "a.py:23", "a.py:25"] {
        assert!(said.contains(line), "{line} may call it: {said}");
    }
}

/// Such tests are started in their own folder.
#[test]
fn a_path_above_counts_from_the_folder_of_the_file() {
    let (_folder, root) = project(&[
        ("qa/common/util.py", "def zero():\n    pass\n"),
        (
            "qa/batch/batch_test.py",
            "import sys\nsys.path.append(\"../common\")\nimport util as iu\ndef test_a():\n    iu.zero()\n",
        ),
        ("run.py", "import sys\nsys.path.append(\"../common\")\nimport util\nutil.zero()\n"),
    ]);
    assert_eq!(callers(&root, "zero"), ["qa/batch/batch_test.py test_a"]);
}

#[test]
fn a_test_uses_the_fixtures_that_its_parameters_name() {
    let (_folder, root) = project(&[
        ("app.py", "def make():\n    pass\n"),
        (
            "tests/conftest.py",
            "import pytest\nfrom app import make\nfrom .shared import *\n\
             @pytest.fixture\ndef app():\n    return make()\n\
             @pytest.fixture(name=\"client\")\ndef make_client(app):\n    return app\n\
             @pytest.fixture(autouse=True)\ndef clean():\n    pass\n\
             def helper():\n    pass\n",
        ),
        ("tests/shared.py", "import pytest\n@pytest.fixture\ndef db():\n    pass\n"),
        (
            "tests/web/conftest.py",
            "import pytest\n@pytest.fixture\ndef app(app):\n    return app\n",
        ),
        (
            "tests/web/test_a.py",
            "import pytest\nfrom unittest import mock\n\
             def test_near(app): pass\n\
             def test_renamed(client): pass\n\
             def test_not_by_its_function(make_client): pass\n\
             def test_shared(db, tmp_path): pass\n\
             def test_no_fixture(helper): pass\n\
             @pytest.mark.parametrize(\"db, x\", [(1, 2)])\ndef test_given(db, x): pass\n\
             @pytest.mark.parametrize(\"db\", [1], indirect=True)\ndef test_indirect(db): pass\n\
             @mock.patch(\"app.make\")\ndef test_patched(db, client): pass\n\
             def not_a_test(db): pass\n\
             class TestIt:\n\
             \x20   @pytest.fixture\n    def db(self): pass\n\
             \x20   def test_own(self, db): pass\n\
             @pytest.mark.usefixtures(\"client\")\nclass TestAll:\n\
             \x20   def test_any(self): pass\n",
        ),
        ("tests/test_b.py", "def test_far(app): pass\ndef test_default(app=1): pass\n"),
    ]);
    assert_eq!(
        callers(&root, "app --in tests/conftest.py --depth 1"),
        ["tests/conftest.py make_client", "tests/test_b.py test_far", "tests/web/conftest.py app"]
    );
    assert_eq!(callers(&root, "app --in tests/web/conftest.py"), ["tests/web/test_a.py test_near"]);
    assert_eq!(
        callers(&root, "make_client"),
        [
            "tests/web/test_a.py TestAll",
            "tests/web/test_a.py test_patched",
            "tests/web/test_a.py test_renamed",
        ]
    );
    assert_eq!(
        callers(&root, "db --in tests/shared.py"),
        ["tests/web/test_a.py test_indirect", "tests/web/test_a.py test_shared"]
    );
    assert_eq!(callers(&root, "helper"), [""; 0]);
    assert_eq!(callers(&root, "make").len(), 8);

    // The project names more of them in one place.
    write(&root, "tests/more.py", "import pytest\n@pytest.fixture\ndef mail(): pass\n");
    write(&root, "tests/test_mail.py", "def test_mail(mail): pass\n");
    assert_eq!(callers(&root, "mail"), [""; 0]);
    write(&root, "conftest.py", "pytest_plugins = [\"tests.more\"]\n");
    assert_eq!(callers(&root, "mail"), ["tests/test_mail.py test_mail"]);

    // A module that is named there names more of them.
    write(&root, "tests/deep.py", "import pytest\n@pytest.fixture\ndef stamp(mail): pass\n");
    write(&root, "tests/test_stamp.py", "def test_stamp(stamp): pass\n");
    assert_eq!(callers(&root, "stamp"), [""; 0]);
    let more =
        "import pytest\npytest_plugins = [\"tests.deep\"]\n@pytest.fixture\ndef mail(): pass\n";
    write(&root, "tests/more.py", more);
    assert_eq!(callers(&root, "stamp"), ["tests/test_stamp.py test_stamp"]);

    // A new conftest.py comes between, and goes again.
    write(&root, "tests/web/more/conftest.py", "");
    write(&root, "tests/web/more/test_c.py", "def test_c(app): pass\n");
    let near = "app --in tests/web/conftest.py";
    assert_eq!(callers(&root, near).len(), 2);
    let own = "import pytest\n@pytest.fixture\ndef app(): pass\n";
    write(&root, "tests/web/more/conftest.py", own);
    assert_eq!(callers(&root, near).len(), 1);
    assert_eq!(callers(&root, "app --in tests/web/more/conftest.py").len(), 1);
    fs::remove_file(root.join("tests/web/more/conftest.py")).unwrap();
    assert_eq!(callers(&root, near).len(), 2);
}

/// `test`, or `test <- file` with the file that is loaded without an import.
fn reached_tests(root: &Path, file: &str) -> Vec<String> {
    let answer = ask(root, &format!("affected {file} --json"));
    let text = |value: &Value| value.as_str().map(ToOwned::to_owned);
    let shown = |one: &Value| match text(&one["loaded_through"]) {
        Some(through) => format!("{} <- {through}", text(&one["test_path"]).unwrap()),
        None => text(&one["test_path"]).unwrap(),
    };
    answer.as_array().unwrap().iter().map(shown).collect()
}

#[test]
fn a_change_also_reaches_tests_that_import_nothing_of_it() {
    let (_folder, root) = project(&[
        ("shop/__init__.py", "from .setup import start\n"),
        ("shop/setup.py", "def start(): pass\n"),
        ("shop/cart.py", "def pay(): pass\n"),
        ("shop/web/__init__.py", ""),
        ("shop/web/page.py", "def show(): pass\n"),
        ("db.py", "def connect(): pass\n"),
        ("tests/conftest.py", "import db\n"),
        ("tests/test_cart.py", "from shop.cart import pay\ndef test_pay(): pay()\n"),
        ("tests/web/conftest.py", ""),
        ("tests/web/test_page.py", "from shop.web.page import show\ndef test_show(): show()\n"),
        ("tests/web/helper.py", ""),
        ("other/test_db.py", "import db\ndef test_db(): pass\n"),
        ("other/test_none.py", "def test_none(): pass\n"),
    ]);
    assert_eq!(
        reached_tests(&root, "db.py"),
        [
            "other/test_db.py",
            "tests/test_cart.py <- tests/conftest.py",
            "tests/web/test_page.py <- tests/conftest.py",
        ]
    );
    let in_web = "tests/web/test_page.py <- tests/web/conftest.py";
    assert_eq!(reached_tests(&root, "tests/web/conftest.py"), [in_web]);
    assert_eq!(
        reached_tests(&root, "shop/setup.py"),
        ["tests/test_cart.py <- shop/__init__.py", "tests/web/test_page.py <- shop/__init__.py",]
    );
    let in_web = "tests/web/test_page.py <- shop/web/__init__.py";
    assert_eq!(reached_tests(&root, "shop/web/__init__.py"), [in_web]);
    let said = codemap(&root, &["affected", "db.py"]).err;
    let sentence = "2 more test files need `tests/conftest.py`, which pytest loads without an import in the test (`loaded_through`).";
    assert!(said.contains(sentence), "{said}");
    fs::remove_file(root.join("tests/web/conftest.py")).unwrap();
    let in_web = "tests/web/test_page.py <- tests/web/conftest.py";
    assert_eq!(reached_tests(&root, "tests/web/conftest.py"), [in_web]);
}

/// `used name why place`, of the names of a module.
fn unused(root: &Path, recipe: &str, params: &str) -> Vec<String> {
    let answer = ask(root, &format!("query --json --recipe {recipe} --params {params}"));
    let text = |value: &Value| value.as_str().unwrap_or("-").to_owned();
    let shown = |row: &Value| {
        let name = if row["name"].is_null() { &row["file_path"] } else { &row["name"] };
        [name, &row["used"], &row["why"], &row["seen_at"]].map(text).join(" ")
    };
    let mut rows: Vec<String> = answer.as_array().unwrap().iter().map(shown).collect();
    rows.sort_unstable();
    rows
}

#[test]
fn unused_code_is_told_apart_from_code_that_something_else_may_use() {
    let (_folder, root) = project(&[
        (
            "app/tools.py",
            "import os\nfrom functools import cache\nfrom web import route\n\
             LIMIT = 1\n\
             def alone(): return LIMIT\n\
             def imported(): pass\n\
             def by_module(): pass\n\
             @route('/')\ndef page(): pass\n\
             @cache\ndef slow(): pass\n\
             def in_settings(): pass\n\
             def started(): pass\n\
             def in_comment(): pass\n\
             def lost(): pass\n\
             def _own(): pass\n\
             def starred(): pass\n",
        ),
        ("app/__init__.py", "from .tools import imported\nfrom .extra import offered\n"),
        ("app/extra.py", "def offered(): pass\n"),
        ("app/stars.py", "from app.tools import *\nstarred()\n"),
        (
            "app/user.py",
            "import app.tools\napp.tools.by_module()\nfrom gone.tools import lost\nfrom app import tools\n\
             patch.object(tools, 'by_module')\n",
        ),
        ("app/settings.py", "# 'app.tools.in_comment'\nX = 'app.tools.in_settings'\n"),
        ("app/more/urls.py", "urlpatterns = []\n"),
        ("app/management/commands/clean.py", "class Command: pass\nclass Other: pass\n"),
        ("pyproject.toml", "[project.scripts]\nrun = \"app.tools:started\"\n"),
        (
            "conftest.py",
            "import pytest\ndef pytest_configure(): pass\n\
             @pytest.fixture(autouse=True)\ndef clean(): pass\n\
             @pytest.fixture\ndef nobody(): pass\n",
        ),
    ]);
    let all = "path_prefix=app/tools.py,include_uncertain=1";
    let certain = [
        "LIMIT in_own_file only_in_own_file app/tools.py:5",
        "_own no no_use_found -",
        "alone no no_use_found -",
        "in_comment no no_use_found -",
        "slow no no_use_found -",
    ];
    let mut expected = certain.to_vec();
    expected.extend([
        "imported possibly passed_on app/__init__.py:1",
        "in_settings possibly named_in_text app/settings.py:2",
        "lost possibly import_leads_nowhere app/user.py:3",
        "page unknown has_decorator app/tools.py:8",
        "started unknown called_from_outside pyproject.toml:2",
    ]);
    expected.sort_unstable();
    assert_eq!(unused(&root, "unimported-exports", all), expected);
    // The first one is used, so by default it's only counted.
    assert_eq!(unused(&root, "unimported-exports", "path_prefix=app/tools.py"), certain[1..]);
    let list = ["query", "--recipe", "unimported-exports", "--params", "path_prefix=app/tools.py"];
    let said = codemap(&root, &list).err;
    let words =
        "Nobody seems to import 4 exports. 5 more may be used in a way that codemap can't follow:";
    let own = " 1 more is used, but only in its own file. `include_uncertain=1` lists them.";
    assert!(said.contains(words) && said.contains(own), "{said}");
    let of =
        |file: &str| unused(&root, "unimported-exports", &format!("{file},include_uncertain=1"));
    assert_eq!(
        of("path_prefix=app/__init__.py"),
        ["imported unknown called_from_outside -", "offered unknown called_from_outside -"]
    );
    assert_eq!(of("path_prefix=app/stars.py"), [""; 0]);
    assert_eq!(of("path_prefix=app/more/"), ["urlpatterns unknown called_from_outside -"]);
    assert_eq!(
        of("path_prefix=app/management/"),
        ["Command unknown called_from_outside -", "Other possibly file_not_imported -"]
    );
    assert_eq!(
        of("path_prefix=conftest.py"),
        [
            "clean unknown called_by_test_tool -",
            "nobody possibly called_by_test_tool -",
            "pytest_configure unknown called_by_test_tool -",
        ]
    );
}

#[test]
fn functions_files_and_imports_that_nobody_uses() {
    let (_folder, root) = project(&[
        (
            "app/tools.py",
            "from web import route\n@route('/')\ndef page(): pass\ndef alone(): pass\ndef used(): pass\n",
        ),
        ("app/main.py", "from app.tools import used\nif __name__ == '__main__':\n    used()\n"),
        ("app/__init__.py", ""),
        ("app/dead.py", "import app.deader\n"),
        ("app/deader.py", ""),
        ("app/listed.py", "from app import behind\nbehind.x\n"),
        ("app/behind.py", "x = 1\n"),
        ("app/run.py", ""),
        ("app/doc.py", "\"\"\"See app/dead.py\"\"\"\n"),
        ("app/settings.py", "APPS = ['app.listed']\n"),
        ("Makefile", "all:\n\tpython app/run.py\n\tserve app.settings:APPS\n"),
        ("README.md", "`app.deader` is old.\n"),
        (
            "tests/test_a.py",
            "import os\nimport os.path\nimport sys, json as j\nfrom a import (\n    b,\n    c as d,\n)\n\
             try:\n    import fast\nexcept ImportError:\n    fast = None\n\
             import x.y\nfrom b import *\nfrom __future__ import annotations\n\
             def test(): return sys, d, x.z\n",
        ),
    ]);
    let functions = "exported-functions-without-callers";
    assert_eq!(unused(&root, functions, "path_prefix=app/"), ["alone no no_use_found -"]);
    assert_eq!(
        unused(&root, functions, "path_prefix=app/,include_uncertain=1"),
        ["alone no no_use_found -", "page unknown has_decorator app/tools.py:2"]
    );
    what_is_left_out_is_said_in_every_form(&root);
    let files = ask(&root, "query --json --recipe unreached-files --params include_uncertain=1");
    let shown = |row: &Value| {
        format!("{} {} {}", row["file_path"], row["used"], row["named_in"]).replace('"', "")
    };
    let mut files: Vec<String> = files.as_array().unwrap().iter().map(shown).collect();
    files.sort_unstable();
    assert_eq!(
        files,
        [
            "app/dead.py possibly app/doc.py:1",
            "app/deader.py possibly README.md:1",
            "app/doc.py no null"
        ]
    );
    let imports = ask(&root, "query --json --recipe unused-imports --params in_file=tests");
    let shown =
        |row: &Value| format!("{} {}", row["line_start"], row["unused_names"].as_str().unwrap());
    let imports: Vec<String> = imports.as_array().unwrap().iter().map(shown).collect();
    assert_eq!(imports, ["1 [\"os\"]", "2 [\"os.path\"]", "3 [\"j\"]", "4 [\"b\"]"]);
}

#[test]
fn two_imports_with_a_star_both_pass_their_names_on() {
    let (_folder, root) = project(&[
        ("notes/__init__.py", "from notes.api import *\nfrom notes.levels import *\n"),
        ("notes/api.py", "def warn(): pass\ndef quiet(): pass\n"),
        ("notes/levels.py", "LOW = 1\nHIGH = 2\n"),
        ("main.py", "import notes\nfrom notes import LOW\nnotes.warn()\nprint(LOW)\n"),
    ]);
    assert_eq!(callers(&root, "warn"), ["main.py <module>"]);
    let list = |file: &str| {
        unused(&root, "unimported-exports", &format!("path_prefix={file},include_uncertain=1"))
    };
    assert_eq!(list("notes/api.py"), ["quiet possibly passed_on notes/__init__.py:1"]);
    assert_eq!(list("notes/levels.py"), ["HIGH possibly passed_on notes/__init__.py:2"]);
}

#[test]
fn a_package_has_the_modules_that_it_loads() {
    let (_folder, root) = project(&[
        ("lib/geo/__init__.py", "from lib.geo.shapes import Point\nfrom .sizes import SMALL\n"),
        (
            "lib/geo/shapes.py",
            "from lib.geo import late\nclass Point:\n    def make(): pass\nclass Line: pass\ndef area(): pass\ndef quiet(): pass\n",
        ),
        ("lib/geo/sizes.py", "SMALL = 1\nLARGE = 2\nHUGE = 3\n"),
        ("lib/geo/late.py", "def draw(): pass\n"),
        (
            "main.py",
            "from lib import geo\ngeo.shapes.area()\ngeo.shapes.Point.make()\n\
             print(geo.sizes.LARGE)\ngeo.late.draw()\nx: geo.shapes.Line\n",
        ),
        ("tests/test_all.py", "from lib import geo\ndef test(): show(geo)\n"),
    ]);
    assert_eq!(callers(&root, "area"), ["main.py <module>"]);
    assert_eq!(callers(&root, "make"), ["main.py <module>"]);
    let list = unused(&root, "unimported-exports", "path_prefix=lib/,include_uncertain=1");
    assert_eq!(
        list,
        [
            "HUGE no no_use_found -",
            "Point unknown called_from_outside -",
            "SMALL unknown called_from_outside -",
            "SMALL unknown handed_on tests/test_all.py:2",
            "draw unknown handed_on main.py:5",
            "quiet no no_use_found -",
        ]
    );
}

/// `requests` is another module for TypeScript than for Python.
#[test]
fn a_module_that_typescript_declares_is_not_for_python() {
    let types = "declare module 'requests' {\n  export class Session {}\n  export function get(): void;\n}\n";
    let (_folder, root) = project(&[
        ("types.d.ts", types),
        ("web.ts", "import { get } from 'requests';\nget();\n"),
        (
            "a.py",
            "import requests\nfrom requests import Session, get\nclass Mine(Session): pass\nget()\nrequests.get()\n",
        ),
    ]);
    let links = || {
        let calls = ask_sql(
            &root,
            "SELECT count(callee_symbol_id) AS n FROM calls WHERE file_path = 'a.py'",
        );
        let bases = ask_sql(
            &root,
            "SELECT count(base_symbol_id) AS n FROM type_heritage WHERE child_file_path = 'a.py'",
        );
        let names = ask_sql(
            &root,
            "SELECT count(b.resolved_symbol_id) AS n FROM bindings b JOIN \"references\" r ON r.id = b.reference_id JOIN symbols s ON s.id = b.resolved_symbol_id WHERE r.file_path = 'a.py' AND s.file_path <> 'a.py'",
        );
        [calls, bases, names].map(|rows| rows[0]["n"].as_u64().unwrap_or_else(|| panic!("{rows}")))
    };
    assert_eq!(links(), [0, 0, 0]);
    assert_eq!(callers(&root, "get"), ["web.ts <module>"]);
    // The same after an update that reads the declaration again.
    write(&root, "types.d.ts", &format!("{types}export {{}};\n"));
    write(&root, "types.d.ts", &format!("// changed\n{types}"));
    assert_eq!(links(), [0, 0, 0]);
    assert_eq!(callers(&root, "get"), ["web.ts <module>"]);
}

fn ask_sql(root: &Path, sql: &str) -> Value {
    let answer = codemap(root, &["query", "--json", sql]);
    serde_json::from_str(&answer.out).unwrap_or_else(|_| panic!("{}{}", answer.out, answer.err))
}

#[test]
fn a_fixture_that_a_test_takes_is_used() {
    let (_folder, root) = project(&[
        (
            "tests/conftest.py",
            "import pytest\n@pytest.fixture\ndef folder(): pass\n\
             @pytest.fixture\ndef file(folder): pass\n\
             @pytest.fixture\ndef quiet(): pass\n@pytest.fixture\ndef nobody(): pass\n",
        ),
        (
            "tests/test_a.py",
            "import pytest\ndef test_a(file): pass\n\
             @pytest.mark.usefixtures('quiet')\ndef test_b(): pass\n",
        ),
    ]);
    let list =
        unused(&root, "unimported-exports", "path_prefix=tests/conftest.py,include_uncertain=1");
    assert_eq!(list, ["nobody possibly called_by_test_tool -"]);
}

#[test]
fn a_module_that_something_else_may_load_is_not_unused() {
    let (_folder, root) = project(&[
        (
            "pyproject.toml",
            "[build-system]\nrequires = []\n[project]\nname = \"shop\"\nclassifiers = ['Topic :: Utilities']\n",
        ),
        (
            "shop/__init__.py",
            "from importlib import import_module\n\
             def formats(place): return import_module('%s.formats' % place)\n\
             def plugin(name): return import_module(f'shop._plugins.{name}')\n",
        ),
        ("shop/_de/__init__.py", ""),
        ("shop/_de/formats.py", "from shop import _names\nDATE = 'd'\n"),
        ("shop/_names.py", "DAYS = 7\n"),
        ("shop/_plugins/mail.py", "def send(): pass\n"),
        ("shop/api.py", "def order(): pass\n"),
        ("shop/_old.py", "def gone(): pass\n"),
        ("tools/once.py", "def main(): pass\n"),
        ("tests/test_shop.py", "import shop\ndef test(): shop.formats('a'); shop.plugin('b')\n"),
    ]);
    let list = |more: &str| {
        let rows = ask(&root, &format!("query --json --recipe unreached-files{more}"));
        let text = |value: &Value| value.as_str().unwrap_or("-").to_owned();
        let shown = |row: &Value| {
            ["file_path", "used", "why", "seen_at"].map(|name| text(&row[name])).join(" ")
        };
        let mut rows: Vec<String> = rows.as_array().unwrap().iter().map(shown).collect();
        rows.sort_unstable();
        rows
    };
    let certain = ["shop/_old.py no no_use_found -"];
    assert_eq!(list(""), certain);
    let by_formats = "unknown loaded_by_computed_name shop/__init__.py:2";
    let by_plugin = "unknown loaded_by_computed_name shop/__init__.py:3";
    let mut all = certain.map(str::to_owned).to_vec();
    all.extend([
        format!("shop/_de/__init__.py {by_formats}"),
        format!("shop/_de/formats.py {by_formats}"),
        format!("shop/_names.py {by_formats}"),
        format!("shop/_plugins/mail.py {by_plugin}"),
        "shop/api.py unknown in_public_package pyproject.toml".to_owned(),
        // Nothing in its folder is in use, so it may be a script.
        "tools/once.py possibly package_without_start -".to_owned(),
    ]);
    all.sort_unstable();
    assert_eq!(list(" --params include_uncertain=1"), all);
    let names = |file: &str| {
        unused(&root, "unimported-exports", &format!("path_prefix={file},include_uncertain=1"))
    };
    assert_eq!(names("shop/_de/f"), [format!("DATE {by_formats}")]);
    assert_eq!(names("shop/_plugins/"), [format!("send {by_plugin}")]);
    assert_eq!(names("shop/api.py"), ["order unknown in_public_package pyproject.toml"]);
    assert_eq!(names("shop/_old.py"), ["gone possibly file_not_imported -"]);

    // Nobody installs it, and now a name can mean any module.
    write(&root, "pyproject.toml", "[project]\nname = \"shop\"\n");
    write(&root, "tools/any.py", "import importlib, sys\nimportlib.import_module(sys.argv[1])\n");
    let unreached = ["shop/_old.py", "shop/api.py", "tools/once.py"];
    let place = "possibly loaded_by_computed_name tools/any.py:2";
    let all = unreached.map(|file| format!("{file} {place}"));
    let mut found = list(" --params include_uncertain=1");
    found.retain(|row| row.ends_with(place));
    assert_eq!(found, all);
    assert_eq!(list(""), [""; 0]);
    let said = codemap(&root, &["query", "--recipe", "unreached-files"]).err;
    let open = "One place loads a Python module by a name that only the running program knows, the first one is tools/any.py:2.";
    assert!(said.contains(open), "{said}");
}

/// The texts that an agent reads.
fn ask_server(root: &Path, tool: &str, args: &Value) -> Vec<Value> {
    let mut server = project::command_for(root, &["mcp", "--no-watch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let params = json!({ "name": tool, "arguments": args });
    let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
    writeln!(server.stdin.as_ref().unwrap(), "{call}").unwrap();
    let mut line = String::new();
    BufReader::new(server.stdout.as_mut().unwrap()).read_line(&mut line).unwrap();
    server.kill().unwrap();
    server.wait().unwrap();
    let answer: Value = serde_json::from_str(&line).unwrap();
    let blocks = answer["result"]["content"].as_array().unwrap_or_else(|| panic!("{answer}"));
    blocks.iter().map(|block| block["text"].clone()).collect()
}

fn what_is_left_out_is_said_in_every_form(root: &Path) {
    let list = "query --recipe exported-functions-without-callers --params path_prefix=app/";
    let data = json!({
        "count": 1, "why": { "has_decorator": 1 }, "show_with": "include_uncertain=1"
    });
    let asked = |more: &str| {
        let line = format!("{list} {more}");
        codemap(root, &line.split_ascii_whitespace().collect::<Vec<_>>())
    };
    let words = "1 looks unused. 1 more may be used in a way that codemap can't follow: 1 that a decorator gets and may keep. `include_uncertain=1` lists them.";
    let text = asked("").err;
    assert!(text.contains(words) && !text.contains("@codemap"), "{text}");
    let rows = asked("--json").err;
    let line = format!("@codemap/left-out {data}");
    assert!(rows.contains(&line) && !rows.contains(words), "{rows}");
    for shape in ["--summary", "--group-by directory"] {
        let answer = asked(&format!("{shape} --json"));
        let object: Value = serde_json::from_str(&answer.out).unwrap();
        assert_eq!(object["left_out"], data);
        assert!(!answer.err.contains("left-out"), "{}", answer.err);
    }
    let all = codemap(root, &["query", "--json", "--summary", "--recipe", "unreached-files"]);
    let expected = r#"{"count":1,"left_out":{"count":2,"why":{"named_in_text":2},"show_with":"include_uncertain=1"}}"#;
    assert_eq!(all.out.trim_ascii_end(), expected);
    let params = json!({ "path_prefix": "app/" });
    let args = json!({ "recipe": "exported-functions-without-callers", "params": params });
    let blocks = ask_server(root, "query_recipe", &args);
    let block = json!(format!("@codemap/left-out\n{data}"));
    assert!(blocks.contains(&block), "{blocks:#?}");
}

/// Python fails here: `from .sub.x import f` in `a.py` runs `sub/__init__.py` first.
#[test]
fn a_cycle_runs_through_a_package() {
    let start = [
        ("p/__init__.py", "from .near import n\n"),
        ("p/near.py", "from .far import m\nn = 1\n"),
        ("p/far.py", "m = 1\n"),
        ("p/sub/__init__.py", "from ..a import A\n"),
        ("p/sub/x.py", "def f(): pass\n"),
    ];
    let (_folder, root) = project(&start);
    let cycles = |import: &str| {
        write(&root, "p/a.py", &format!("import os\n{import}\nclass A: pass\n"));
        let args = ["query", "--json", "--recipe", "circular-imports"];
        let rows: Vec<Value> = serde_json::from_str(&codemap(&root, &args).out).unwrap();
        let shown =
            |row: &Value| format!("{} {}", row["path"].as_str().unwrap(), row["line_start"]);
        rows.iter().map(shown).collect::<Vec<_>>()
    };
    let both = [
        "p/a.py -> p/sub/__init__.py -> p/a.py 2",
        "p/sub/__init__.py -> p/a.py -> p/sub/__init__.py 1",
    ];
    assert_eq!(cycles("from .sub.x import f"), both);
    assert_eq!(cycles("import p.sub.x"), both);
    assert_eq!(cycles("from . import far"), [""; 0]);
    let lazy = cycles("def g():\n    from .sub.x import f\n");
    assert_eq!(lazy.len(), 2);
    assert!(lazy[0].contains("-lazy->"), "{lazy:?}");
}
