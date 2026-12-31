//! `codemap move app/tools.py#save app/store.py`. Python itself is the judge: a program
//! has to print the same after a move.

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

fn moved(project: &Project, args: &[&str]) -> Value {
    let before = printed(project);
    let files = project.files();
    let dry = project.json(&[&["move", "--dry-run", "--json"], args].concat());
    assert_eq!(project.files(), files);
    let answer = project.json(&[&["move", "--yes", "--json"], args].concat());
    assert_eq!(answer["applied"], true, "{answer}");
    assert_eq!(dry["changed"], answer["changed"]);
    let now: Vec<(String, String)> = project
        .files()
        .into_iter()
        .map(|(path, text)| (path, String::from_utf8_lossy(&text).into_owned()))
        .collect();
    assert_eq!(printed(project), before, "{now:#?}");
    answer
}

fn refuses(project: &Project, args: &[&str]) -> String {
    let files = project.files();
    let answer = project.json(&[&["move", "--yes", "--json"], args].concat());
    assert!(project.files() == files, "{answer}");
    let error = answer["error"].as_str().unwrap_or_else(|| panic!("{answer}"));
    error.strip_prefix("codemap move: ").unwrap().to_owned()
}

/// `file:line text (reason)` of what is left alone.
fn left_alone(answer: &Value) -> Vec<String> {
    let left = answer["left_alone"].as_array().unwrap().iter();
    left.map(|it| {
        let field = |name: &str| it[name].as_str().unwrap().to_owned();
        format!(
            "{}:{} {} ({})",
            field("file_path"),
            it["line_start"],
            field("text"),
            field("reason")
        )
    })
    .collect()
}

#[test]
fn a_function_goes_to_a_new_file_with_what_it_needs() {
    let project = project(&[
        ("app/__init__.py", "from .tools import save\n"),
        (
            "app/tools.py",
            "\"\"\"Tools.\"\"\"\n\nfrom __future__ import annotations\n\nimport json\nimport os.path\nfrom typing import TYPE_CHECKING\n\nfrom . import base\nfrom .base import LIMIT, name_of\n\nif TYPE_CHECKING:\n    from .base import Thing\n\n__all__ = [\"save\", \"other\"]\n\nOWN = 1\n\n\n# How it is saved.\n# In two lines.\n@base.twice\ndef save(thing: Thing) -> str:\n    \"\"\"Saves it.\"\"\"\n    from .base import late\n\n    return json.dumps([name_of(thing), os.path.basename(\"a/b\"), LIMIT, late()])  # done\n\n\nsave.retries = 3\n\n\ndef other():\n    return LIMIT + OWN\n",
        ),
        ("app/deep/__init__.py", ""),
        (
            "app/base.py",
            "LIMIT = 5\n\n\nclass Thing:\n    pass\n\n\ndef name_of(thing):\n    return type(thing).__name__\n\n\ndef late():\n    return \"late\"\n\n\ndef twice(function):\n    return function\n",
        ),
        (
            "main.py",
            "from app import save as passed_on\nfrom app.tools import (\n    other,\n    save,  # it\n)\n\nprint(save(1), other(), passed_on(\"\"), save.retries)\n\n\ndef late():\n    from app.tools import save as s, other\n    return s(2.0)\n\n\nprint(late())\n",
        ),
    ]);
    let answer = moved(&project, &["app/tools.py#save", "app/deep/store.py"]);
    assert_eq!(
        project.read("app/deep/store.py"),
        "from __future__ import annotations\n\nimport json\nimport os.path\nfrom typing import TYPE_CHECKING\n\nfrom .. import base\nfrom ..base import LIMIT, name_of\n\nif TYPE_CHECKING:\n    from ..base import Thing\n\n\n# How it is saved.\n# In two lines.\n@base.twice\ndef save(thing: Thing) -> str:\n    \"\"\"Saves it.\"\"\"\n    from ..base import late\n\n    return json.dumps([name_of(thing), os.path.basename(\"a/b\"), LIMIT, late()])  # done\n\n\nsave.retries = 3\n"
    );
    assert_eq!(
        project.read("app/tools.py"),
        "\"\"\"Tools.\"\"\"\n\nfrom __future__ import annotations\n\nfrom .base import LIMIT\n\n__all__ = [\"other\"]\n\nOWN = 1\n\n\ndef other():\n    return LIMIT + OWN\n"
    );
    assert_eq!(project.read("app/__init__.py"), "from .deep.store import save\n");
    assert_eq!(
        project.read("main.py"),
        "from app import save as passed_on\nfrom app.tools import (\n    other,  # it\n)\nfrom app.deep.store import save\n\nprint(save(1), other(), passed_on(\"\"), save.retries)\n\n\ndef late():\n    from app.tools import other\n    from app.deep.store import save as s\n    return s(2.0)\n\n\nprint(late())\n"
    );
    assert_eq!(
        left_alone(&answer),
        ["app/deep/store.py:16 @base.twice (it runs when this file loads now, not app/tools.py)"]
    );
}

#[test]
fn a_file_that_is_there_takes_the_code_where_it_is_needed() {
    let project = project(&[
        ("app/__init__.py", ""),
        (
            "app/a.py",
            "import json\nfrom app.c import three\n\nONE = 1\nTWO = three() - 1\n\n\ndef text(it):\n    return json.dumps(it)\n\n\ndef stays():\n    return text(TWO)\n",
        ),
        (
            "app/b.py",
            "\"\"\"B.\"\"\"\nimport os\n\nfrom app.a import text\nfrom app.c import four\n\nEARLY = text(1)\n\n\ndef late():\n    return four()\n\n\nif __name__ == \"__main__\":\n    print(late())\n",
        ),
        ("app/d.py", "def own():\n    pass\n\n\nif __name__ == \"__main__\":\n    own()\n"),
        ("app/c.py", "def three():\n    return 3\n\n\ndef four():\n    return 4\n"),
        (
            "main.py",
            "from app import b, c\nfrom app.a import stays\n\nprint(b.EARLY, b.late(), stays(), c.three())\n",
        ),
    ]);
    // `b.py` uses it already.
    moved(&project, &["app/a.py#text", "app/b.py"]);
    assert_eq!(
        project.read("app/b.py"),
        "\"\"\"B.\"\"\"\nimport os\nimport json\n\nfrom app.c import four\n\ndef text(it):\n    return json.dumps(it)\n\n\nEARLY = text(1)\n\n\ndef late():\n    return four()\n\n\nif __name__ == \"__main__\":\n    print(late())\n"
    );
    assert_eq!(
        project.read("app/a.py"),
        "from app.c import three\nfrom app.b import text\n\nONE = 1\nTWO = three() - 1\n\n\ndef stays():\n    return text(TWO)\n"
    );
    // Above the main part.
    moved(&project, &["app/a.py#stays,TWO", "app/d.py"]);
    assert_eq!(
        project.read("app/d.py"),
        "from app.c import three\nfrom app.b import text\n\n\ndef own():\n    pass\n\n\nTWO = three() - 1\n\n\ndef stays():\n    return text(TWO)\n\n\nif __name__ == \"__main__\":\n    own()\n"
    );
    assert_eq!(project.read("app/a.py"), "ONE = 1\n");
}

#[test]
fn what_would_mean_something_else_does_not_move() {
    let project = project(&[
        (
            "a.py",
            "import json\nimport os\nfrom c import *\n\ntry:\n    import fast\nexcept ImportError:\n    fast = None\n\ncount = 0\n\n\ndef bump():\n    global count\n    count += 1\n\n\ndef read():\n    return count\n\n\ndef where():\n    return __file__\n\n\ndef quick():\n    return fast\n\n\ndef star():\n    return from_c()\n\n\ndef text(it):\n    return json.dumps(it) + str(max(1, 2))\n\n\nx, y = 1, 2\nif os.name:\n    z = 3\n\n\ndef all_names():\n    return globals()\n\n\ndef dead():\n    return helper()\n\n\ndef helper():\n    return 1\n\n\nsteps = [1]\ntotal = sum(steps)\nsteps = None\n",
        ),
        ("b.py", "import ujson as json\n\n\ndef where():\n    return 1\n"),
        ("c.py", "def from_c():\n    return 1\n"),
        ("d.py", "def max(a, b):\n    return a\n"),
        ("e.py", "from a import where as own\n"),
        ("f.pyi", "x: int\n"),
        ("main.py", "print(1)\n"),
    ]);
    let mut wrong = Vec::new();
    for (from, to, reason) in [
        ("a.py#none", "n.py", "a.py doesn't declare none at its top level."),
        (
            "a.py#json",
            "n.py",
            "a.py:1 only imports json. Move it out of the file that declares it.",
        ),
        ("a.py#x", "n.py", "a.py:38 declares y in the same statement."),
        (
            "a.py#z",
            "n.py",
            "a.py:40 declares z inside of another statement, such as `if` or `try`.",
        ),
        (
            "a.py#count",
            "n.py",
            "a.py:14 gives count a new value while the program runs. Whoever imports it would keep the old one.",
        ),
        ("a.py#bump", "n.py", "a.py:14 gives count a new value, which another file can't do."),
        (
            "a.py#read",
            "n.py",
            "the moved code uses count, and a.py:14 gives it a new value while the program runs. An import would keep the old one.",
        ),
        (
            "a.py#where",
            "n/n.py",
            "a.py:23 uses __file__, which says something else in another file.",
        ),
        (
            "a.py#quick",
            "n.py",
            "the moved code uses fast, and a.py:6 is only one way to it, as in `try` with `except ImportError`.",
        ),
        (
            "a.py#star",
            "n.py",
            "a.py:31 uses from_c, which can come from the `import *` at a.py:3. Import it by its name first.",
        ),
        ("a.py#where", "b.py", "b.py:4 has a where of its own."),
        ("a.py#text", "b.py", "the moved code uses json of a.py, but b.py:1 has another json."),
        ("a.py#text", "d.py", "a.py:35 means the max of Python, but d.py has a max of its own."),
        (
            "a.py#dead",
            "n.py",
            "only the moved code uses helper of a.py. Move them together: codemap move a.py#dead,helper n.py",
        ),
        (
            "a.py#total",
            "n.py",
            "the moved code reads steps while the file loads, and a.py:57 changes it after that. An import would bring what it is at the end.",
        ),
        (
            "a.py#text",
            "f.py",
            "f.pyi is beside f.py, and a declaration would have to move in both.",
        ),
        (
            "a.py#text",
            "n.ts",
            "a.py and n.ts aren't in the same language, so a symbol can't move between them.",
        ),
    ] {
        let said = refuses(&project, &[from, to]);
        if said != reason {
            wrong.push(format!("{from} {to}: {said}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn a_place_that_can_not_follow_stops_the_move() {
    let project = project(&[
        ("shop/__init__.py", "from shop.a import *\n"),
        (
            "shop/a.py",
            "__all__ = [\"one\", \"two\"]\n\n\ndef one():\n    return 1\n\n\ndef two():\n    return 2\n",
        ),
        ("member.py", "import shop.a\n\nprint(shop.a.one())\n"),
        ("star.py", "from shop.a import *\n\nprint(one())\n"),
        ("main.py", "import member\nimport star\nfrom shop import one\n\nprint(one())\n"),
    ]);
    assert_eq!(
        refuses(&project, &["shop/a.py#one", "shop/b.py"]),
        "not everybody can follow. main.py:3 imports one from shop, which has it from `import *`. member.py:3 takes it as shop.a.one. star.py:3 uses one, which comes with `import *` on line 1. With --keep-export, the old file still exports it, and these places stay as they are."
    );
    moved(&project, &["shop/a.py#one", "shop/b.py", "--keep-export"]);
    assert_eq!(
        project.read("shop/a.py"),
        "from shop.b import one\n\n\n__all__ = [\"one\", \"two\"]\n\n\ndef two():\n    return 2\n"
    );
}

#[test]
fn names_that_others_look_for_stay_or_are_named() {
    let project = project(&[
        (
            "pyproject.toml",
            "[build-system]\nrequires = [\"setuptools\"]\n\n[project]\nname = \"shop\"\n\n[tool.setuptools.packages.find]\nwhere = [\"src\"]\n",
        ),
        ("src/shop/__init__.py", ""),
        (
            "src/shop/a.py",
            "import logging\nimport typing as t\n\nfrom shop.b import two\n\nif t.TYPE_CHECKING:  # no cover\n    import decimal\n\n    from shop.b import Two\n\nlogger = logging.getLogger(__name__)\n\n\ndef __getattr__(name):\n    raise AttributeError(name)\n\n\ndef one(it: \"decimal.Decimal\"):\n    return two(it)\n\n\ndef three(it: \"Two\"):\n    return one(it)\n",
        ),
        ("src/shop/b.py", "class Two:\n    pass\n\n\ndef two(it):\n    return it\n"),
        ("src/shop/c.py", "\"\"\"C.\"\"\"\n\nimport pytest_less\n"),
        ("tests/conftest.py", "import pytest\n\n\n@pytest.fixture\ndef top():\n    return 1\n"),
        (
            "tests/one/conftest.py",
            "import pytest\n\n\n@pytest.fixture\ndef near():\n    return 1\n",
        ),
        (
            "tests/one/test_a.py",
            "def test_near(near):\n    assert near\n\n\ndef test_top(top):\n    assert top\n",
        ),
        (
            "tools/run.py",
            "def help():\n    return 1\n\n\ndef run():\n    return help()\n\n\nhelp()\n",
        ),
        ("main.py", "print(1)\n"),
    ]);
    let mut wrong = Vec::new();
    for (from, to, reason) in [
        (
            "src/shop/a.py#__getattr__",
            "src/shop/n.py",
            "Python looks for __getattr__ in src/shop/a.py.",
        ),
        (
            "src/shop/a.py#one",
            "tests/n.py",
            "src/shop/a.py would import tests/n.py, which isn't in the package that others install.",
        ),
        (
            "tools/run.py#run",
            "src/shop/n.py",
            "src/shop/n.py would import tools/run.py, which isn't in the package that others install.",
        ),
        (
            "src/shop/b.py",
            "tests/b.py",
            "src/shop/a.py would import tests/b.py, which isn't in the package that others install.",
        ),
        (
            "tests/one/test_a.py#test_near",
            "tests/two/test_b.py",
            "test_near asks for the fixture near of tests/one/conftest.py, which tests/two/test_b.py doesn't get.",
        ),
    ] {
        let said = refuses(&project, &[from, to]);
        if said != reason {
            wrong.push(format!("{from} {to}: {said}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    let answer = moved(&project, &["tests/one/test_a.py#test_top", "tests/two/helpers.py"]);
    assert_eq!(
        left_alone(&answer),
        ["tests/two/helpers.py:1 test_top (pytest doesn't look for tests in this file)"]
    );
    let answer = moved(&project, &["src/shop/a.py#logger", "src/shop/log.py"]);
    assert_eq!(
        left_alone(&answer),
        ["src/shop/log.py:3 __name__ (it says something else here than in src/shop/a.py)"]
    );
    // The block for types is written as before, and the imports stand in their groups.
    moved(&project, &["src/shop/a.py#one", "src/shop/c.py"]);
    assert_eq!(
        project.read("src/shop/c.py"),
        "\"\"\"C.\"\"\"\n\nimport typing as t\n\nimport pytest_less\n\nfrom shop.b import two\n\nif t.TYPE_CHECKING:  # no cover\n    import decimal\n\n\ndef one(it: \"decimal.Decimal\"):\n    return two(it)\n"
    );
    assert_eq!(
        project.read("src/shop/a.py"),
        "import typing as t\n\nfrom shop.c import one\n\nif t.TYPE_CHECKING:  # no cover\n    from shop.b import Two\n\n\ndef __getattr__(name):\n    raise AttributeError(name)\n\n\ndef three(it: \"Two\"):\n    return one(it)\n"
    );
}

#[test]
fn a_package_that_hands_on_everything_stops_the_move() {
    let base = [
        ("shop/a.py", "def one():\n    return 1\n\n\ndef two():\n    return 2\n"),
        ("main.py", "import shop\n\nprint(shop.one())\n"),
    ];
    for (init, reason) in [
        (
            "from .a import *\n\n__all__ = [\"one\"]\n",
            "main.py:3 takes it as shop.one. shop/__init__.py:3 uses one, which comes with `import *` on line 1",
        ),
        ("from .a import *\n", "main.py:3 takes it as shop.one"),
    ] {
        let project = project(&[&[("shop/__init__.py", init)][..], &base].concat());
        let said = refuses(&project, &["shop/a.py#one", "shop/b.py"]);
        assert!(said.starts_with(&format!("not everybody can follow. {reason}. With")), "{said}");
        moved(&project, &["shop/a.py#one", "shop/b.py", "--keep-export"]);
    }
}

#[test]
fn a_circle_counts_only_if_python_can_not_load_it() {
    // `b.py` takes only the module of `a.py`, and uses it later.
    let project = project(&[
        ("a.py", "import b\n\n\ndef one():\n    return 1\n\n\ndef two():\n    return b.late()\n"),
        ("b.py", "import a\n\n\ndef late():\n    return a.three\n"),
        ("c.py", "from a import one\n\nthree = one()\n"),
        ("alone.py", "import json\n\n\ndef only():\n    return json\n"),
        ("d.py", "from c import three\nfrom a import one\n\nfour = 4\n"),
        ("env/__init__.py", "from env.errors import Wrong\n"),
        (
            "env/errors.py",
            "class Bad(Exception):\n    pass\n\n\nclass Wrong(Bad):\n    pass\n\n\nclass Late(Bad):\n    pass\n",
        ),
        (
            "main.py",
            "import a\nimport c\nimport d\n\na.three = 3\nprint(a.two(), c.three, d.four)\n",
        ),
    ]);
    moved(&project, &["a.py#one", "b.py"]);
    assert_eq!(project.read("c.py"), "from b import one\n\nthree = one()\n");
    assert_eq!(
        refuses(&project, &["b.py#one", "d.py"]),
        "d.py:1 takes three from c.py, which would still be loading then. Python can't load files that need each other in a circle."
    );
    // Python loads `env/__init__.py` before `env/errors.py`.
    assert_eq!(
        refuses(&project, &["env/errors.py#Wrong", "f.py"]),
        "env/__init__.py:1 takes Wrong from f.py, which would still be loading then. Python can't load files that need each other in a circle."
    );
    // Nothing but the code was in the file.
    moved(&project, &["alone.py#only", "e.py"]);
    assert_eq!(project.read("alone.py"), "");
}

#[test]
fn a_type_in_quotes_or_in_a_comment_keeps_its_import() {
    let project = project(&[
        ("a/__init__.py", ""),
        (
            "a/b.py",
            "from typing import Any, List\n\nimport a.c\n\n\ndef one(x):\n    # type: (Any) -> a.c.Item\n    return x\n\n\ndef two(x):\n    # type: (List[Any]) -> None\n    return x\n",
        ),
        ("a/c.py", "class Item:\n    pass\n"),
        (
            "a/types.py",
            "from typing import TYPE_CHECKING, Union\n\nif TYPE_CHECKING:\n    from a.c import Item\n\nNames = Union[\"Item\", str]\nOther = Union[\"Item\", int]\n",
        ),
        ("main.py", "import a.b\nimport a.types\n\nprint(a.b.two(1))\n"),
    ]);
    moved(&project, &["a/b.py#one", "a/d.py"]);
    assert_eq!(
        project.read("a/d.py"),
        "from typing import Any\n\nimport a.c\n\n\ndef one(x):\n    # type: (Any) -> a.c.Item\n    return x\n"
    );
    assert_eq!(
        project.read("a/b.py"),
        "from typing import Any, List\n\n\ndef two(x):\n    # type: (List[Any]) -> None\n    return x\n"
    );
    moved(&project, &["a/types.py#Names", "a/names.py"]);
    assert_eq!(
        project.read("a/names.py"),
        "from typing import TYPE_CHECKING, Union\n\nif TYPE_CHECKING:\n    from a.c import Item\n\nNames = Union[\"Item\", str]\n"
    );
}

#[test]
fn an_empty_file_and_one_without_types_take_the_code() {
    let project = project(&[
        ("a/__init__.py", ""),
        (
            "a/b.py",
            "from __future__ import annotations\n\nimport json\n\n\ndef one(x: int):\n    return json.dumps(x)\n\n\ndef two(x: int):\n    return json.dumps(x)\n\n\ndef three(x: Late):\n    return x\n\n\ndef four(x: Late):\n    return x\n\n\nclass Late:\n    pass\n\n\njson.loads(\"1\")\n",
        ),
        ("a/c.py", "# Only this.\n"),
        ("a/d.py", "\"\"\"D.\"\"\"\n\nimport json\n\n\ndef own(x):\n    return json.dumps(x)\n"),
        ("a/e.py", "# E.\ndef own(x: int):\n    return x\n"),
        (
            "main.py",
            "from a.b import one, two, three, four\n\nprint(one(1), two(2), three(3), four(4))\n",
        ),
    ]);
    moved(&project, &["a/b.py#one", "a/__init__.py"]);
    assert_eq!(
        project.read("a/__init__.py"),
        "from __future__ import annotations\n\nimport json\n\n\ndef one(x: int):\n    return json.dumps(x)\n"
    );
    moved(&project, &["a/b.py#two", "a/c.py"]);
    assert_eq!(
        project.read("a/c.py"),
        "# Only this.\n\nfrom __future__ import annotations\n\nimport json\n\n\ndef two(x: int):\n    return json.dumps(x)\n"
    );
    moved(&project, &["a/b.py#three,Late", "a/d.py"]);
    assert_eq!(
        project.read("a/d.py"),
        "\"\"\"D.\"\"\"\n\nfrom __future__ import annotations\n\nimport json\n\n\ndef own(x):\n    return json.dumps(x)\n\n\ndef three(x: Late):\n    return x\n\n\nclass Late:\n    pass\n"
    );
    assert_eq!(
        refuses(&project, &["a/b.py#four", "a/e.py"]),
        "a/b.py has `from __future__ import annotations`, and a/e.py hasn't, so Python would read the types at once. Add it there first."
    );
}

/// Whoever loads `named.py` at its new place loads `short/__init__.py` first, and that
/// one needs the class of a file that is still loading.
#[test]
fn a_file_does_not_move_into_a_circle_that_python_can_not_load() {
    let project = project(&[
        ("p/__init__.py", "from .app import App\n"),
        ("p/app.py", "from .keys.load import load\n\n\nclass App:\n    pass\n"),
        ("p/keys/__init__.py", ""),
        ("p/keys/load.py", "from .named import get\n\n\ndef load():\n    return get()\n"),
        ("p/keys/named.py", "def get():\n    return 1\n"),
        ("p/short/__init__.py", "from .prompt import prompt\n"),
        ("p/short/prompt.py", "from p.app import App\n\n\ndef prompt():\n    return App()\n"),
        ("p/late/__init__.py", "from . import prompt\n"),
        ("p/late/prompt.py", "import p.app\n\n\ndef prompt():\n    return p.app.App()\n"),
        ("main.py", "import p\n\nprint(p.App.__name__)\n"),
    ]);
    assert_eq!(
        refuses(&project, &["p/keys/named.py", "p/short/named.py"]),
        "p/short/prompt.py:1 takes App from p/app.py, which would still be loading then, if p/__init__.py is loaded first. Python can't load files that need each other in a circle."
    );
    moved(&project, &["p/keys/named.py", "p/late/named.py"]);
    moved(&project, &["p/late", "p/later"]);
    moved(&project, &["p/keys/load.py", "p/load.py"]);
}

#[test]
fn a_fixture_moves_to_where_all_its_tests_find_it() {
    let fixture = |name: &str, more: &str| {
        format!("@pytest.fixture{more}\ndef {name}():\n    return \"{name}\"\n")
    };
    let test = [
        "import pytest".to_owned(),
        fixture("db", ""),
        "@pytest.fixture\ndef user(db):\n    return db\n".to_owned(),
        fixture("clean", "(autouse=True)"),
        fixture("client", ""),
        fixture("named", "(name=\"other\")"),
        "def test_a(user, client):\n    assert user, client\n".to_owned(),
    ];
    let shared = [
        "import pytest".to_owned(),
        fixture("page", ""),
        "@pytest.fixture\ndef site(page):\n    return page\n".to_owned(),
    ];
    let shared = shared.join("\n\n");
    let project = project(&[
        ("tests/conftest.py", "import os\n\nHERE = os.name\n"),
        ("tests/api/test_a.py", &test.join("\n\n")),
        ("tests/api/deep/test_b.py", "def test_b(client):\n    assert client\n"),
        ("tests/api/shared.py", &shared),
        ("tests/api/deep/conftest.py", "pytest_plugins = [\"tests.api.shared\"]\n"),
        ("tests/web/conftest.py", "import pytest\n"),
        ("main.py", "print(1)\n"),
    ]);
    let from = |name: &str| format!("tests/api/test_a.py#{name}");
    for (name, to, reason) in [
        (
            "user",
            "tests/conftest.py",
            "user asks for the fixture db of tests/api/test_a.py, which tests/conftest.py doesn't get.",
        ),
        (
            "user,db",
            "tests/web/conftest.py",
            "tests/api/test_a.py asks for the fixture user, and pytest wouldn't look for it in tests/web/conftest.py.",
        ),
        (
            "user,db",
            "tests/api/fixtures.py",
            "tests/api/test_a.py asks for the fixture user, and pytest wouldn't look for it in tests/api/fixtures.py.",
        ),
        (
            "clean",
            "tests/conftest.py",
            "the fixture clean has `autouse`, so it would count for other tests.",
        ),
        (
            "named",
            "tests/conftest.py",
            "the fixture named has another name for tests, which codemap doesn't follow.",
        ),
        // An installed plugin gives it to `test_b`.
        (
            "client",
            "tests/conftest.py",
            "tests/api/deep/test_b.py has another fixture client, and tests could get the wrong one.",
        ),
    ] {
        assert_eq!(refuses(&project, &[&from(name), to]), reason, "{name}");
    }
    assert_eq!(
        refuses(&project, &["tests/api/shared.py#page", "tests/api/conftest.py"]),
        "tests/api/shared.py asks for the fixture page, and pytest wouldn't look for it in tests/api/conftest.py."
    );
    moved(&project, &[&from("user,db"), "tests/conftest.py"]);
    assert_eq!(
        project.read("tests/conftest.py"),
        "import os\n\nimport pytest\n\nHERE = os.name\n\n\n@pytest.fixture\ndef db():\n    return \"db\"\n\n\n@pytest.fixture\ndef user(db):\n    return db\n"
    );
}

#[test]
fn an_import_for_types_is_not_enough_for_code_that_runs() {
    let project = project(&[
        (
            "a.py",
            "from __future__ import annotations\n\nfrom pathlib import Path\nfrom typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    from decimal import Decimal\n\n\ndef one(it: Decimal) -> str:\n    return Path(str(it)).name\n\n\ndef two(it: Path) -> None:\n    return None\n\n\ndef three() -> str:\n    return one(Path())\n",
        ),
        (
            "b.py",
            "from __future__ import annotations\n\nfrom typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    from pathlib import Path\n\n    from c import Late  # late\n\n\ndef own(it: Path, late: Late) -> None:\n    return None\n",
        ),
        ("c.py", "class Late:\n    pass\n"),
        ("main.py", "from a import one, two\n\nprint(one(1), two(1))\n"),
    ]);
    // Only its types name `Path`.
    moved(&project, &["a.py#two", "b.py"]);
    moved(&project, &["a.py#one", "b.py"]);
    assert_eq!(
        project.read("b.py"),
        "from __future__ import annotations\n\nfrom typing import TYPE_CHECKING\nfrom pathlib import Path\n\nif TYPE_CHECKING:\n    from c import Late  # late\n    from decimal import Decimal\n\n\ndef own(it: Path, late: Late) -> None:\n    return None\n\n\ndef two(it: Path) -> None:\n    return None\n\n\ndef one(it: Decimal) -> str:\n    return Path(str(it)).name\n"
    );
}

#[test]
fn an_import_for_types_comes_along_from_among_other_statements() {
    let project = project(&[
        (
            "a.py",
            "from __future__ import annotations\n\nimport typing as t\n\nif t.TYPE_CHECKING:\n    from decimal import Decimal\n\n    Many = list[Decimal]\n\n\ndef one(it: Decimal) -> str:\n    return str(it)\n",
        ),
        ("main.py", "from a import one\n\nprint(one(1))\n"),
    ]);
    moved(&project, &["a.py#one", "b.py"]);
    assert_eq!(
        project.read("b.py"),
        "from __future__ import annotations\n\nimport typing as t\n\nif t.TYPE_CHECKING:\n    from decimal import Decimal\n\n\ndef one(it: Decimal) -> str:\n    return str(it)\n"
    );
}

#[test]
fn what_is_left_of_a_list_and_the_new_imports_look_as_before() {
    let project = project(&[
        (
            "a/b.py",
            "import json\n\nfrom a.c import three\n\n__all__ = (\n    \"one\", \"two\",\n    \"four\",\n)\n\n\ndef one():\n    return 1\n\n\ndef two():\n    return json.dumps(three() + one())\n\n\ndef four():\n    return one()\n",
        ),
        ("a/c.py", "def three():\n    return 3\n"),
        ("a/__init__.py", ""),
        ("main.py", "from a.b import four, two\n\nprint(two(), four())\n"),
    ]);
    moved(&project, &["a/b.py#two", "a/d.py"]);
    assert_eq!(
        project.read("a/d.py"),
        "import json\n\nfrom a.c import three\nfrom a.b import one\n\n\ndef two():\n    return json.dumps(three() + one())\n"
    );
    assert_eq!(
        project.read("a/b.py"),
        "__all__ = (\n    \"one\",\n    \"four\",\n)\n\n\ndef one():\n    return 1\n\n\ndef four():\n    return one()\n"
    );
}

#[test]
fn a_test_that_puts_something_else_into_the_old_file_is_named() {
    let project = project(&[
        ("app/__init__.py", ""),
        (
            "app/tools.py",
            "import json\nimport time\n\n\ndef helper():\n    return 1\n\n\ndef one():\n    return json.dumps([time.time() > 0, helper()])\n\n\ndef two():\n    return time.time() + helper()\n",
        ),
        (
            "tests/test_one.py",
            "from unittest.mock import patch\n\nfrom app import tools\nfrom app.tools import one, two\n\n\ndef test_one(monkeypatch):\n    with patch(\"app.tools.time.time\"), patch(\"app.tools.helper\"):\n        one()\n    monkeypatch.setattr(tools, \"helper\", int)\n    tools.time = None\n    assert tools.helper() == 1 and tools.time.time()\n    tools.json.dumps(two())\n    patch(\"other.tools.time\", \"helper\")\n",
        ),
        ("main.py", "from app.tools import one\n\nprint(one())\n"),
    ]);
    let answer = moved(&project, &["app/tools.py#one", "app/one.py"]);
    assert_eq!(
        left_alone(&answer),
        [
            "tests/test_one.py:9 helper (the moved code reads the helper of app/one.py now)",
            "tests/test_one.py:9 time (the moved code reads the time of app/one.py now)",
            "tests/test_one.py:11 helper (the moved code reads the helper of app/one.py now)",
            "tests/test_one.py:12 time (the moved code reads the time of app/one.py now)",
            "tests/test_one.py:14 json (app/tools.py has no json any more)",
        ]
    );
}

/// Sphinx shows only the end of a name with `~` in front. A docstring has such names too.
#[test]
fn a_moved_module_is_named_in_the_docs() {
    let project = Project::new(&[
        (".codemap/config.json", "{ \"python\": true }"),
        ("app/__init__.py", ""),
        ("app/words.py", "def told():\n    pass\n"),
        ("app/use.py", "\"\"\"See :func:`~app.words.told`.\"\"\"\nfrom app.words import told\n"),
        (
            "docs/how.rst",
            "Call :func:`app.words.told`,\nor :func:`~app.words.told`,\nin ~app.words.told.\n",
        ),
    ]);
    let answer = project.json(&["move", "--dry-run", "--json", "app/words.py", "app/texts.py"]);
    let places: Vec<String> = answer["left_alone"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| format!("{}:{}", it["file_path"].as_str().unwrap(), it["line_start"]))
        .collect();
    assert_eq!(places, ["app/use.py:1", "docs/how.rst:1", "docs/how.rst:2"], "{answer}");
}
