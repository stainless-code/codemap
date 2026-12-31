//! What codemap says for certain about Python has to be so. Each of these projects
//! once made it say `no` about something that Python or pytest uses, and running it
//! has shown that.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;
use std::path::{Path, PathBuf};
use std::thread;

use project::codemap;
use serde_json::Value;
use tempfile::TempDir;

fn project(files: &[(&str, &str)]) -> (TempDir, PathBuf) {
    let (folder, root) = project::make(true);
    let config = [(".codemap/config.json", r#"{"python":true}"#)];
    for (path, text) in files.iter().chain(&config) {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    (folder, root)
}

const RECIPES: [&str; 3] =
    ["unimported-exports", "exported-functions-without-callers", "unreached-files"];

/// The rows of the three lists, each with the name of its list.
fn lists(root: &Path) -> Vec<(&'static str, Value)> {
    let rows_of = |recipe| {
        let params = "include_uncertain=1,row_limit=-1";
        let answer =
            codemap(root, &["query", "--json", "--recipe", recipe, "--params", params]).out;
        let rows: Vec<Value> = serde_json::from_str(&answer).unwrap();
        rows.into_iter().map(move |row| (recipe, row))
    };
    RECIPES.into_iter().flat_map(rows_of).collect()
}

/// `no no_use_found`, for each row that has the name or the file.
fn uses(lists: &[(&str, Value)], thing: &str) -> Vec<String> {
    let mut found = Vec::new();
    for (recipe, row) in lists {
        let text = |key: &str| row[key].as_str().unwrap_or_default();
        if text("name") == thing || text("file_path") == thing && *recipe == "unreached-files" {
            found.push(format!("{} {}", text("used"), text("why")));
        }
    }
    found.sort();
    found.dedup();
    found
}

struct Sure {
    what: &'static str,
    files: &'static [(&'static str, &'static str)],
    /// A name or a file, and what the lists say about it. Nothing if it's in none.
    uses: &'static [(&'static str, &'static [&'static str])],
}

const PLUG: (&str, &str) = ("plug.py", "def plug():\n    return 7\n");
const FIXTURE: &str = "import pytest\n@pytest.fixture\ndef special():\n    return 1\n@pytest.fixture\ndef other():\n    return 1\n";
const COMPUTED: &[&str] = &["possibly named_by_computed_name"];
/// Nobody imports its file, and it does nothing by itself.
const UNREAD: &[&str] = &["possibly file_not_imported"];
const DATA: &[&str] = &["possibly test_data"];
const UNUSED: &[&str] = &["no no_use_found"];
const PUBLIC: &[&str] = &["unknown in_public_package"];
const OWN: &[&str] = &["in_own_file only_in_own_file"];

#[rustfmt::skip]
const CASES: &[Sure] = &[
    Sure { what: "a file loaded by its place", files: &[
        PLUG, ("lost.py", "def lost(): pass\n"),
        ("tests/test_load.py", "import importlib.util\nfrom pathlib import Path\nspec = importlib.util.spec_from_file_location('plug', Path(__file__).resolve().parent.parent / 'plug.py')\nmod = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(mod)\ndef test_plug():\n    assert mod.plug() == 7\n"),
    // Nothing follows `mod.plug` back to the file yet, so the whole module counts as handed on.
    ], uses: &[("plug", &["unknown handed_on"]), ("plug.py", &[]), ("lost", UNREAD), ("lost.py", &["no no_use_found"])] },
    Sure { what: "a loader, a script and a module by name", files: &[
        PLUG, ("tools/run.py", "def go(): pass\n"), ("tools/named.py", "def named(): pass\n"),
        ("tests/test_a.py", "import os, runpy\nfrom importlib.machinery import SourceFileLoader\nHERE = os.path.dirname(__file__)\ndef test_a():\n    path = os.path.join(HERE, '..', 'plug.py')\n    SourceFileLoader('plug', path).load_module()\n    runpy.run_path(f'{HERE}/x.py')\n    runpy.run_path(path_name=os.path.join(HERE, '../tools/run.py'))\n    runpy.run_module('tools.named')\n"),
    ], uses: &[("plug.py", &[]), ("tools/run.py", &[]), ("tools/named.py", &[])] },
    Sure { what: "fixtures by name", files: &[
        ("conftest.py", FIXTURE),
        ("test_a.py", "def test_a(request):\n    assert request.getfixturevalue('special') == 1\n"),
    ], uses: &[("special", &[]), ("other", &["possibly called_by_test_tool"])] },
    Sure { what: "a mark for a whole file", files: &[
        ("conftest.py", FIXTURE),
        ("test_a.py", "import pytest\npytestmark = [pytest.mark.usefixtures('special')]\ndef test_a(): pass\n"),
        ("test_b.py", "import pytest\nclass TestB:\n    pytestmark = pytest.mark.usefixtures('other')\n    def test_b(self): pass\n"),
    ], uses: &[("special", &[]), ("other", &[])] },
    Sure { what: "a fixture by a computed name", files: &[
        ("conftest.py", FIXTURE),
        ("test_a.py", "import pytest\n@pytest.mark.parametrize('name', ['special'])\ndef test_a(name, request):\n    request.getfixturevalue(name)\n"),
    ], uses: &[("special", COMPUTED), ("other", COMPUTED)] },
    Sure { what: "the own names by a text", files: &[
        ("a.py", "import sys\ndef one(): pass\ndef two(): pass\ndef three(): pass\ndef four(): pass\ndef lost(): pass\nglobals()['one']()\nlocals()['two']()\nprint(globals().get('three'))\ndef run():\n    return getattr(sys.modules[__name__], 'four')()\nrun()\n"),
    ], uses: &[("one", OWN), ("two", OWN), ("three", OWN), ("four", OWN), ("lost", UNREAD)] },
    Sure { what: "the own names by a computed one", files: &[
        ("a.py", "def one(): pass\ndef run(name):\n    return globals()[name]()\n"),
        ("b.py", "def two(): pass\n"),
        ("c.py", "def three(): pass\nfor name in ['x']:\n    globals()[name] = 1\n\ndef shown():\n    here = 1\n    return '{here}'.format(**locals())\nshown()\n"),
    ], uses: &[("one", COMPUTED), ("two", UNREAD), ("three", UNREAD)] },
    Sure { what: "code in a text", files: &[
        ("a.py", "from b import one, two, three, lost\nexec('one()')\nprint(eval('two() + 1'))\nexec('''\nif three.x:\n    three()\n''')\n"),
        ("b.py", "def one(): pass\ndef two(): return 1\ndef three(): pass\ndef lost(): pass\n"),
        ("c.py", "def four(): pass\ndef run(code):\n    exec(code)\n"),
        ("d.py", "def five(): pass\ndef run2(code):\n    exec(code, {})\n"),
    ], uses: &[("one", &[]), ("two", &[]), ("three", &[]), ("four", COMPUTED), ("five", UNREAD)] },
    Sure { what: "classes that their base notes", files: &[
        ("base.py", "class Plugin:\n    def __init_subclass__(cls): pass\nclass Meta(type): pass\nclass Field(metaclass=Meta): pass\nclass Plain: pass\ndef with_metaclass(m, b): pass\nclass Old(with_metaclass(Meta, object)): pass\n"),
        ("some.py", "from abc import ABCMeta\nfrom base import Plugin, Field, Plain, Old\nclass Six(Old): pass\nclass One(Plugin): pass\nclass Two(One): pass\nclass Three(Field): pass\nclass Four(Plain): pass\nclass Five(metaclass=ABCMeta): pass\n"),
        ("shop/db.py", "from django.db import models\nfrom sqlalchemy.orm import declarative_base, DeclarativeBase\nfrom django.contrib.auth.models import AbstractUser\nclass Article(models.Model): pass\nclass Special(Article): pass\nclass User(AbstractUser): pass\nBase = declarative_base()\nclass Row(Base): pass\nclass New(DeclarativeBase): pass\nclass Row2(New): pass\n"),
    ], uses: &[
        ("One", &["possibly registered_by_base"]), ("Two", &["possibly registered_by_base"]),
        ("Three", &["possibly registered_by_base"]), ("Six", &["possibly registered_by_base"]), ("Four", UNREAD), ("Five", UNREAD),
        ("Special", &["possibly registered_by_base"]), ("User", &["possibly registered_by_base"]),
        ("Row", &["possibly registered_by_base"]), ("Row2", &["possibly registered_by_base"]),
    ] },
    Sure { what: "a class by the end of its module and its name", files: &[
        ("src/shop/apps/checkout/forms.py", "class Gateway: pass\nclass Address: pass\nclass Lost: pass\n"),
        ("src/shop/apps/checkout/views.py", "from shop.core import get_class, get_classes\nGate = get_class('checkout.forms', 'Gateway')\nA, B = get_classes('checkout.forms', ['Address', 'Other'])\n"),
        ("src/shop/core.py", "def get_class(a, b): pass\ndef get_classes(a, b): pass\n"),
        ("src/shop/apps/checkout/use.py", "from .forms import *\n"),
    ], uses: &[("Gateway", &["possibly named_in_text"]), ("Address", &["possibly named_in_text"]), ("Lost", &["no no_use_found"])] },
    Sure { what: "settings from another file", files: &[
        ("shop/defaults.py", "PAGE_SIZE = 20\nLOST_SIZE = 1\nlower = 2\n"), ("settings.py", "from shop.defaults import *\n"),
        ("shop/views.py", "from django.conf import settings\nprint(settings.PAGE_SIZE, settings.lower)\n"),
    ], uses: &[("PAGE_SIZE", &["possibly called_on_unknown_object"]), ("LOST_SIZE", &["possibly passed_on"]), ("lower", &["no no_use_found"])] },
    Sure { what: "the same function in several extensions", files: &[
        ("bot/games/quiz.py", "def setup(bot): pass\ndef lost(bot): pass\n"), ("bot/help.py", "def setup(bot): pass\ndef lost(bot): pass\n"),
        ("bot/other.py", "def get(db): pass\n"), ("bot/more/news.py", "def setup(bot): pass\ndef get(db): pass\n"),
        ("bot/more/shop.py", "def get(db): pass\n"), ("bot/more/use.py", "from .shop import get\nget(1)\n"),
        ("test_all.py", "from bot import help, other\nfrom bot.games import quiz\nfrom bot.more import news\n"),
    ], uses: &[("setup", &["possibly same_name_in_folder"]), ("lost", &["no no_use_found"]), ("get", UNUSED)] },
    Sure { what: "a command in each file of a folder", files: &[
        ("tool/commands/__init__.py", ""), ("tool/commands/a.py", "class Command: pass\ndef helper(): pass\n"),
        ("tool/commands/b.py", "class Command: pass\n"), ("tool/commands/c.py", "class Command: pass\n"),
        ("test_all.py", "from tool.commands import a, b, c\n"),
    ], uses: &[("Command", &["possibly same_name_in_folder"]), ("helper", &["no no_use_found"])] },
    Sure { what: "what a package offers", files: &[
        ("pyproject.toml", "[build-system]\nrequires = []\n[project]\nname = \"tool\"\nclassifiers = [\"Topic :: Utilities\"]\n"),
        ("docs/__init__.py", ""), ("docs/shown.py", "def shown(): pass\n"), ("docs/use.py", "from . import shown\n"),
        ("tool/__init__.py", ""), ("tool/text.py", "def indent(): pass\ndef join(): pass\ndef fill(): pass\nfill()\ndef _own(): pass\n"),
        ("tool/_db.py", "def lost(): pass\n"), ("tool/use.py", "from .text import *\nfrom ._db import *\njoin()\n"),
        ("tool/tests/__init__.py", ""), ("tool/tests/helpers.py", "def inner(): pass\ninner()\n"),
        ("tests/__init__.py", ""), ("tests/helpers.py", "def helper(): pass\nhelper()\n"),
    ], uses: &[
        ("indent", PUBLIC), ("fill", PUBLIC), ("join", &[]), ("shown", UNUSED),
        // Their names ask others to leave them alone.
        ("lost", UNUSED), ("_own", UNUSED), ("inner", DATA), ("helper", DATA),
    ] },
    Sure { what: "a package that a README installs", files: &[
        ("setup.py", "from setuptools import setup\nsetup(name='Tool.Box')\n"), ("README.rst", "Get it::\n\n  pip install -U tool-box\n"),
        ("box/__init__.py", ""), ("box/text.py", "def indent(): pass\n"), ("box/use.py", "from . import text\n"),
    ], uses: &[("indent", PUBLIC)] },
    Sure { what: "a package that a workflow uploads", files: &[
        ("pyproject.toml", "[build-system]\nrequires = []\n[project]\nname = \"box\"\n"), (".github/workflows/release.yml", "- run: uv publish --index ours\n"),
        ("box.py", "def indent(): pass\n"), ("other.py", "def lost(): pass\n"), ("tests/test_box.py", "import box, other\n"),
    ], uses: &[("indent", PUBLIC), ("lost", UNUSED)] },
    Sure { what: "an app that can be built like a package", files: &[
        ("pyproject.toml", "[build-system]\nrequires = []\n[project]\nname = \"box\"\n"), ("README.md", "pip install -e .\n"),
        ("box/__init__.py", ""), ("box/text.py", "def indent(): pass\n"), ("box/use.py", "from . import text\n"),
    ], uses: &[("indent", UNUSED)] },
    Sure { what: "an app that a server runs", files: &[
        ("pyproject.toml", "[build-system]\nrequires = []\n[project]\nname = \"box\"\nclassifiers = [\"Topic :: Utilities\"]\n"),
        ("Dockerfile", "CMD [\"uvicorn\", \"box.main:app\"]\n"),
        ("box/__init__.py", ""), ("box/text.py", "def indent(): pass\n"), ("box/main.py", "from . import text\napp = 1\n"),
    ], uses: &[("indent", UNUSED), ("app", &["possibly named_in_text"])] },
    Sure { what: "a library with a name in a config that only looks like an app, and a manifest inside its package", files: &[
        ("pyproject.toml", "[build-system]\nrequires = []\n[project]\nname = \"box\"\nclassifiers = [\"Topic :: Utilities\"]\n"),
        ("ci.yml", "lint: box.text.wrapper\n"), ("demo.ipynb", "{\"source\": [\"from box.text import app\"]}\n"),
        ("box/__init__.py", ""), ("box/text.py", "def indent(): pass\ndef wrapper(): pass\n"), ("tests/test_all.py", "import box.text\nimport lid.cap\n"),
        ("lib/lid/__init__.py", ""), ("lib/lid/cap.py", "def close(): pass\n"),
        ("lib/lid/setup.py", "from setuptools import setup\nsetup(name='lid', packages=['lid'], classifiers=['Topic :: Utilities'])\n"),
    ], uses: &[("indent", PUBLIC), ("close", PUBLIC)] },
    Sure { what: "a function that is imported and never called", files: &[
        ("shop/__init__.py", "from .notes import extend  # noqa: F401\n__all__ = []\n"), ("shop/notes.py", "def extend(): pass\ndef lost(): pass\n"),
        ("shop/a.py", "def run(): pass\n"), ("shop/b.py", "def run(): pass\n"),
        ("shop/use.py", "import sys\nif sys.platform == 'win32':\n    from .a import run\nelse:\n    from .b import run\nfrom .notes import lost\nrun()\n"),
    ], uses: &[("extend", &[]), ("run", &[]), ("lost", &["no imported_not_called"])] },
    Sure { what: "plugins below a package that the call names", files: &[
        ("shop/__init__.py", ""), ("shop/plugins/__init__.py", ""), ("shop/plugins/flags/__init__.py", "from . import more\ndef load(app): pass\n"),
        ("shop/plugins/flags/more.py", "def lost(): pass\n"), ("shop/plugins/mail.py", "def load(app): pass\n"), ("shop/tool.py", "def fixed(): pass\ndef lost2(): pass\n"),
        ("shop/other.py", "from importlib import import_module\nfor name in NAMES:\n    name = '.' + name\n    import_module(name, package='shop.plugins').load(1)\nimport_module('.tool', 'shop').fixed()\n"),
        ("test_all.py", "from shop.plugins import flags, mail\nfrom shop import other, tool\n"),
    ], uses: &[
        ("load", &["unknown loaded_by_computed_name"]), ("lost", UNUSED), ("fixed", &["unknown handed_on"]), ("lost2", &["unknown handed_on"]),
    ] },
    Sure { what: "a package without a build system, and folders without a file of their own", files: &[
        ("pyproject.toml", "[project]\nname = \"box\"\nclassifiers = ['Topic :: Utilities']\n"), ("release.sh", "twine upload dist/*\n"),
        ("box/__init__.py", ""), ("box/bots/mail/run.py", "def start(): pass\n"), ("box/text.py", "def indent(): pass\n"),
        ("tests/test_all.py", "import box.text\nfrom box.bots.mail import run\n"),
    ], uses: &[("start", PUBLIC), ("indent", PUBLIC)] },
    Sure { what: "a website with classifiers", files: &[
        ("pyproject.toml", "[project]\nname = \"box\"\nclassifiers = ['Topic :: Utilities']\n"),
        ("box/__init__.py", ""), ("box/text.py", "def indent(): pass\n"), ("tests/test_all.py", "import box.text\n"),
    ], uses: &[("indent", UNUSED)] },
    Sure { what: "the same name in several plugins", files: &[
        ("bots/a/mail.py", "class Mail: pass\nBOT = Mail\nlogger = 1\n"), ("bots/b/file.py", "class File: pass\nBOT = File\nlogger = 1\n"), ("bots/c/web.py", "class Web: pass\nBOT = Web\nlogger = 1\nprint(logger)\n"),
        ("test_all.py", "from bots.a import mail\nfrom bots.b import file\nfrom bots.c import web\nweb._hidden()\nstart(1)._shown()\n"),
        ("bots/d.py", "def _shown(): pass\nhandler404 = 1\n"), ("test_d.py", "import bots.d\n"),
    ], uses: &[("BOT", &["possibly same_name_in_folder"]), ("logger", &["in_own_file only_in_own_file", "no no_use_found"]), ("_shown", &["possibly called_on_unknown_object"]), ("handler404", &["unknown called_from_outside"])] },
    Sure { what: "an addon of Odoo, and a class that asks for those below it", files: &[
        ("cart/__manifest__.py", "{'name': 'Cart'}\n"), ("cart/__init__.py", "from . import models\n"), ("cart/models.py", "class Cart: pass\n"),
        ("patches.py", "class Patch:\n    def run(self):\n        return [one() for one in Patch.__subclasses__()]\n"),
        ("test_patch.py", "from patches import Patch\nclass TimePatch(Patch): pass\nPatch().run()\n"),
        ("near.py", "def close(): pass\ndef lost(): pass\n"), ("test_near.py", "from . near import close\nclose()\n"),
    ], uses: &[
        ("cart/__manifest__.py", &["unknown called_from_outside"]), ("cart/__init__.py", &["unknown called_from_outside"]), ("cart/models.py", &["unknown called_from_outside"]),
        ("TimePatch", &["possibly registered_by_base"]), ("close", &[]), ("lost", UNUSED),
    ] },
    Sure { what: "a package in the root", files: &[
        ("setup.py", "from setuptools import setup\nsetup(name='box', package_dir={'box': '.'}, classifiers=['Topic :: Utilities'])\n"),
        ("__init__.py", ""), ("text.py", "def indent(): pass\n"), ("tests/test_a.py", "import box.text\n"),
    ], uses: &[("indent", PUBLIC)] },
    Sure { what: "tests that the settings of pytest name, and a module that a loader gets", files: &[
        ("pyproject.toml", "[tool.pytest.ini_options]\npython_files = ['_*_.py', 'test_*.py']\ntestpaths = ['checks']\n"),
        ("checks/_waits_.py", "from . import _runs_\nfrom _runs_ import helper\ndef test_waits(): helper()\n"),
        ("checks/_runs_.py", "def test_runs(): pass\ndef helper(): pass\ndef lost(): pass\nseam = load('core.seam')\n"),
        ("tools/_other_.py", "def test_nothing(): pass\n"), ("test_all.py", "import tools._other_\nimport addon.core.seam\n"),
        ("addon/core/seam.py", "def suggest(): pass\n"), ("addon/core/use.py", "print(seam.suggest)\n"),
        ("skills/style.py", "def apply(): pass\ndef reset(): pass\nprint('from style import apply')\n"),
    ], uses: &[
        ("test_runs", &["unknown called_by_test_tool"]), ("lost", UNUSED), ("test_nothing", UNUSED), ("suggest", &["possibly named_in_text"]),
        ("apply", &["possibly named_in_text"]), ("reset", UNREAD),
    ] },
    Sure { what: "many classes below one that no code names", files: &[
        ("shop/base.py", "class Document: pass\nclass Shape: pass\nclass ShopError(Exception): pass\n"),
        ("shop/all.py", "from .base import Document, Shape, ShopError\nclass A(Document): pass\nclass B(Document): pass\nclass C(Document): pass\nclass D(Document): pass\nclass E(Document): pass\nclass F(Shape): pass\nclass G(ShopError): pass\nclass H(ShopError): pass\nclass I(ShopError): pass\nclass J(ShopError): pass\nclass K(ShopError): pass\n_lock = None\ndef lock():\n    global _lock\n    _lock = open('a')\nlock()\ntry:\n    from typing import NoReturn\nexcept ImportError:\n    class NoReturn: pass\ndef never() -> NoReturn: pass\n"),
        ("test_all.py", "import shop.all\n"),
    ], uses: &[("A", &["possibly registered_by_base"]), ("F", UNUSED), ("G", UNUSED), ("_lock", &[]), ("NoReturn", &["in_own_file only_in_own_file"])] },
    Sure { what: "names that another language or a notebook asks for", files: &[
        ("box/__init__.py", ""), ("box/_x.py", "_CODES = {}\ndef _gone(): pass\nclass Fare: pass\nclass Taxi: pass\n"), ("src/types.rs", "static CODES: Lazy = Lazy::new(\"box._x\", &[\"_CODES\"]);\n// \"_gone\"\n"),
        ("docs/model.py", "class Shown: pass\nclass Lost: pass\n"), ("docs/index.qmd", "```{python}\nfrom model import Shown\n```\n"), ("docs/use.py", "import model\n"),
        ("test_all.py", "import pytest\nimport box._x\nplace = pytest.fixture(lambda tmp_path: tmp_path)\nnp = pytest.importorskip('numpy')\ndatabase = factories.make_proc()\nlive = tasks_live\nother = factories.make_proc()\ndef test_a(database, live): pass\n"),
        ("make/shown.py", "import unittest\nclass Basic(unittest.TestCase):\n    def test_a(self): pass\ndef helper(): pass\n"),
    ], uses: &[
        ("_CODES", &["possibly named_in_text"]), ("_gone", UNUSED), ("Shown", &["possibly named_in_text"]), ("Lost", UNUSED), ("place", &["possibly called_by_test_tool"]), ("np", &["possibly called_by_test_tool"]), ("database", &["possibly called_by_test_tool"]), ("live", &["possibly called_by_test_tool"]), ("other", UNUSED), ("helper", UNREAD),
    ] },
    Sure { what: "two loaders in a folder, a config that names a class, and a class that takes over a name", files: &[
        ("app/codes/base.py", "def load(): pass\ndef lost(): pass\n"), ("app/codes/plain.py", "def load(): pass\n"), ("test_all.py", "from app.codes import base, plain\nfrom app import words\nimport tests.helpers\nwords.Locale()\n"),
        ("tests/helpers.py", "class Upper: pass\nclass Lower: pass\n"), ("tests/config/a.yaml", "x:\n  class: helpers.Upper\n"),
        ("app/clean.zcml", "<subscriber handler=\".tidy._sweep\" />\n"), ("app/tidy.py", "def _sweep(event): pass\ndef _swept(event): pass\n"), ("app/__init__.py", ""),
        ("tests/__init__.py", ""), ("tests/spaces.py", "class InShapes:\n    Circle = 1\nclass Listener: pass\nfind('InShapes.Circle', 'spaces.Listener')\nclass Holder: pass\nstart('tests.spaces:Holder.server')\nimport cProfile\ndef _work(): pass\ndef _idle(): pass\ncProfile.run('_work()')\n"), ("tests/test_b.py", "import app.tidy\nfrom tests import spaces\n"),
        ("docs/how.rst", "Call :func:`app.words.told`.\n"), ("CHANGES.md", "- `app.words.untold` is new\n"),
        ("tests/test_types.py", "from typing import assert_type\ndef _loads(a: int) -> None:\n    assert_type(a, int)\ndef test_c(): pass\n"), ("tests/conftest.py", "pytest_collect_file = Sybil()\n"),
        ("app/words.py", "def told(): pass\ndef untold(): pass\nclass Many(list): pass\nclass Locale:\n    Many = Many\n"),
    ], uses: &[
        ("load", &["possibly same_name_in_folder"]), ("lost", UNUSED), ("Upper", &["possibly named_in_text"]), ("Lower", UNUSED), ("Many", OWN),
        ("_sweep", &["possibly named_in_text"]), ("_swept", UNUSED), ("InShapes", &["possibly named_in_text"]), ("Listener", &["possibly named_in_text"]), ("Holder", &["possibly named_in_text"]), ("_work", &[]), ("_idle", UNUSED),
        ("told", &["possibly named_in_text"]), ("untold", UNUSED), ("_loads", &["possibly called_by_test_tool"]), ("pytest_collect_file", &["unknown called_by_test_tool"]),
    ] },
    Sure { what: "a text in the file that has the name", files: &[
        ("shop/__init__.py", ""), ("shop/versions.py", "def answer(): return find('shop.versions', '_answer')\ndef _answer(): pass\nSHOWN_AT = 23\nWHERE = __name__ + '.SHOWN_AT'\nclass ByName: pass\nclass InAll: pass\nprint('shop.versions.' 'ByName')\n__all__ = ['answer', 'InAll']\nT_co = TypeVar('T_co')\n_h, WIDTH, _p = size()\n_a, _b = size()\nprint(WHERE, WIDTH)\n"),
        ("shop/use.py", "from .versions import answer\nanswer()\n"),
        ("tests/data/cases/odd.py", "class A: pass\ndef test_a(): pass\n"), ("tests/test_odd.py", "def test_odd(): read('odd')\n"),
    ], uses: &[
        ("_answer", &["possibly named_in_text"]), ("SHOWN_AT", &["possibly named_in_text"]), ("ByName", &["possibly named_in_text"]), ("InAll", UNUSED), ("T_co", UNUSED), ("_h", &[]), ("_p", &[]), ("_a", UNUSED), ("A", DATA),
    ] },
    Sure { what: "names that are only for their file", files: &[
        ("shop/__init__.py", ""), ("shop/cart.py", "import atexit\n_LIMIT = 1\ndef _gone(): pass\ndef _used(): pass\n_used()\n@atexit.register\ndef _kept(): pass\ndef _named(): pass\n__version__ = '1'\ndef _patched(): pass\n"),
        ("shop/use.py", "from . import cart\nHOOK = 'shop.cart._named'\nprint(cart._patched, HOOK)\n"),
    ], uses: &[
        ("_LIMIT", UNUSED), ("_gone", UNUSED), ("_used", &[]), ("_kept", &["unknown has_decorator"]),
        ("_named", &["possibly named_in_text"]), ("_patched", &[]),
    ] },
    Sure { what: "a package that nobody else installs", files: &[
        ("pyproject.toml", "[build-system]\nrequires = []\n[project]\nname = \"tool\"\nclassifiers = [\"Private :: Do Not Upload\"]\n"),
        ("tool/__init__.py", ""), ("tool/text.py", "def indent(): pass\ndef join(): pass\n"), ("tool/use.py", "from .text import join\njoin()\n"),
    ], uses: &[("indent", UNUSED)] },
    Sure { what: "a word in quotes", files: &[
        ("docs/_ext/mydocs.py", "def setup(app): pass\n"), ("docs/conf.py", "extensions = ['mydocs']\n"),
        ("shop/__init__.py", ""), ("shop/cms_apps.py", "class ParentApp: pass\nclass ChildApp: pass\ndef remove(): pass\n"),
        ("shop/use.py", "from .cms_apps import *\nadd(apphook='ParentApp', how='remove', what='shop')  # 'ChildApp'\n"),
    ], uses: &[
        ("setup", &["unknown called_from_outside"]), ("docs/_ext/mydocs.py", &["possibly named_in_text"]),
        ("ParentApp", &["possibly named_in_text"]), ("ChildApp", &["no no_use_found"]), ("remove", &["no no_use_found"]),
    ] },
    Sure { what: "what a conftest takes with a star", files: &[
        ("workers.py", "from tools import build\nimage = build('.')\nbox = build(image='{image.id}')\n"), ("tools.py", "def build(x): pass\ndef lost(): pass\n"),
        ("conftest.py", "from workers import *\nfrom tools import build\n"),
    ], uses: &[("image", &["possibly called_by_test_tool"]), ("lost", &["no no_use_found"])] },
    Sure { what: "settings that a named module takes with a star", files: &[
        ("manage.py", "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n"), ("shop/__init__.py", ""),
        ("shop/settings.py", "from .base import *\nDEBUG = True\n"), ("shop/base.py", "from .more import *\nUSE_TZ = True\nhelper = 1\n"), ("shop/more.py", "USE_I18N = True\n"),
    ], uses: &[
        ("DEBUG", &["possibly named_in_text"]), ("USE_TZ", &["possibly passed_on"]),
        ("USE_I18N", &["possibly named_in_text"]), ("helper", &["possibly named_in_text"]),
    ] },
    Sure { what: "names that pytest and unittest look for", files: &[
        ("tests/base.py", "import unittest\nclass Shared(unittest.TestCase):\n    def test_a(self): pass\n"),
        ("tests/test_a.py", "import pytest\nfrom tests.base import Shared\npytestmark = pytest.mark.slow\nother = 1\nclass More(Shared):\n    size = 2\nclass Deep(More): pass\nTestMachine = Deep.TestCase\n"),
    ], uses: &[
        ("pytestmark", &["unknown called_by_test_tool"]), ("More", &["unknown called_by_test_tool"]),
        ("Deep", &["unknown called_by_test_tool"]), ("TestMachine", &["unknown called_by_test_tool"]), ("other", &["no no_use_found"]),
    ] },
    Sure { what: "a script that the build runs", files: &[
        ("pyproject.toml", "[tool.poetry.build]\nscript = \"tools/build.py\"\n[tool.ruff.per-file-ignores]\n\"tools/lost.py\" = [\"T201\"]\n"),
        ("tools/build.py", "def build(setup): pass\n"), ("tools/lost.py", "def lost(): pass\n"),
    ], uses: &[("build", &["unknown called_from_outside"]), ("lost", UNREAD)] },
    Sure { what: "classes below one of an installed package", files: &[
        ("app/__init__.py", ""), ("app/schema.py", "from enum import Enum\nfrom drf.extensions import Extension\nclass Scheme(Extension): pass\nclass Used(Extension): pass\nclass Plain: pass\nclass Color(Enum): pass\nUsed()\n"),
        ("app/use.py", "from .schema import *\n"),
    ], uses: &[
        ("Scheme", &["possibly registered_by_base"]), ("Used", OWN),
        ("Plain", &["no no_use_found"]), ("Color", &["no no_use_found"]),
    ] },
    Sure { what: "names for whoever loads a file", files: &[
        ("docs/conf.py", "import sys\nsys.path.insert(0, '.')\nproject = 'a'\nhtml_theme = 'b'\n"),
        ("shop/__init__.py", ""), ("shop/nodes.py", "def setup(app): pass\ndef lost(): pass\n"),
        ("shop/app.py", "from .nodes import *\nEXTENSIONS = ['shop.nodes']\nprint(EXTENSIONS)\n"),
        ("site/base.py", "USE_TZ = True\n"), ("site/dev.py", "from .base import *\nDEBUG = True\n"),
        ("tests/data/deco.py", "from shop.app import mark\n@mark\ndef one(): pass\ndef two(): pass\n"),
        ("tests/conftest.py", "import pytest\n@pytest.fixture\ndef browser(): pass\n"),
        ("run.py", "def dead(): pass\nprint(1)\n"), ("blog.py", "import sys\nsys.path.append('.')\nTHEME = 'x'\n"),
    ], uses: &[
        ("html_theme", &["unknown called_from_outside"]), ("setup", &["unknown called_from_outside"]), ("lost", UNUSED),
        ("USE_TZ", &["possibly passed_on"]), ("DEBUG", UNREAD), ("two", DATA),
        ("browser", &["possibly called_by_test_tool"]), ("dead", UNREAD), ("THEME", UNREAD),
    ] },
    Sure { what: "extensions of Sphinx and Pyramid", files: &[
        ("docs/conf.py", "extensions = ['docs.ext.codes']\n"), ("docs/__init__.py", ""), ("docs/ext/__init__.py", ""),
        ("docs/ext/codes.py", "def setup(app): pass\n"), ("examples/shown.py", "def shown(): pass\n"),
        ("web.py", "def includeme(config): pass\n"),
    ], uses: &[
        ("setup", &["unknown called_from_outside"]), ("includeme", &["unknown called_from_outside"]), ("shown", UNREAD), ("examples/shown.py", &["possibly called_from_outside"]), ("docs/ext/codes.py", &[]), ("docs/ext/__init__.py", &[]),
    ] },
    Sure { what: "a module that a text names, and names that nobody writes", files: &[
        ("shop/__init__.py", ""), ("shop/settings.py", "CONTEXT = ['shop.helpers']\n"),
        ("shop/helpers.py", "from abc import ABC\ndef used(): pass\ndef lost(): pass\ndef told(): pass\nclass Lost: pass\nclass Below(ABC): pass\nLIMIT = 1\n"),
        ("shop/alone.py", "def define(): pass\n"), ("tool.yml", "run: shop.alone\n"),
        ("app.py", "from shop.helpers import used\nfrom shop import settings\nused(settings.CONTEXT)\n"),
        ("README.md", "It is `told` what to do.\n"),
    ], uses: &[
        ("lost", UNUSED), ("Lost", UNUSED), ("told", &["possibly named_in_text"]), ("Below", &["possibly named_in_text"]),
        ("LIMIT", &["possibly named_in_text"]), ("define", &["possibly named_in_text"]),
    ] },
    Sure { what: "modules and packages that a text names", files: &[
        ("shop/__init__.py", ""), ("shop/settings.py", "import os\nload(os.environ.get('SHOP', 'shop.dynamic'))\nPLUGINS = ['shop.plug']\n"),
        ("shop/dynamic.py", "def jobs(): pass\n"), ("shop/plug/__init__.py", ""), ("shop/plug/search.py", "indexes = []\n"),
        ("shop/other.py", "def lost(): pass\n"), ("tests/test_a.py", "import shop.dynamic, shop.other, shop.plug.search, shop.settings\ndef test_a(): pass\n"),
        ("maint/run.py", "main('fixers')\n"), ("maint/fixers/__init__.py", ""), ("maint/fixers/one.py", "class Fix: pass\n"),
    ], uses: &[
        ("jobs", &["possibly named_in_text"]), ("indexes", &["possibly named_in_text"]), ("lost", &["no no_use_found"]),
        ("Fix", &["possibly named_in_text"]), ("maint/fixers/one.py", &["possibly named_in_text"]), ("maint/fixers/__init__.py", &["possibly named_in_text"]),
    ] },
    Sure { what: "files for tools and for people", files: &[
        (".semgrep/rule.py", "def shown(): pass\n"), ("contrib/hook.py", "def hook(): pass\n"), ("contrib/lost.py", "def lost(): pass\n"),
        ("docs/use.md", "Copy `contrib/hook.py` into the folder.\n"), ("lib/_vendor/dirs/api.py", "def cache(): pass\n"),
        ("lib/both.py", "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from points import Point\nelse:\n    Point = object\ndef move(p: Point): pass\n"), ("main.py", "import lib.both, lib._vendor.dirs.api\nlib.both.move(1)\n"),
    ], uses: &[
        (".semgrep/rule.py", &["possibly called_from_outside"]), ("contrib/hook.py", &["possibly named_in_text"]), ("contrib/lost.py", &["possibly package_without_start"]),
        ("cache", &["unknown called_from_outside"]), ("Point", OWN),
    ] },
    Sure { what: "a function with two definitions", files: &[
        ("keys.py", "try:\n    import fast\n    def load(): return fast.load()\nexcept ImportError:\n    def load(): return 1\ndef lost(): pass\n"),
        ("main.py", "from keys import load\nload()\n"),
    ], uses: &[("load", &[]), ("lost", &["no no_use_found"])] },
    Sure { what: "a name in __all__ that only its own file uses", files: &[
        ("shop/__init__.py", ""), ("shop/text.py", "__all__ = ['join', 'lost', 'taken']\ndef join(): pass\ndef lost(): pass\ndef taken(): pass\nSIZE = 1\nprint(join(), SIZE)\n"),
        ("main.py", "from shop.text import taken\ntaken()\n"),
    ], uses: &[("join", &["in_own_file only_in_all"]), ("lost", &["no no_use_found"]), ("taken", &[]), ("SIZE", OWN)] },
    Sure { what: "benchmarks that asv finds", files: &[
        ("asv.conf.json", "{\n  // where\n  \"benchmark_dir\": \"./perf/asv\",\n  \"version\": 1\n}\n"),
        ("perf/asv/speed.py", "class Suite:\n    def setup(self): pass\n    def time_it(self): pass\ndef track_size(): return 1\n"), ("perf/other.py", "def lost(): pass\nprint(1)\n"),
        ("lib/asv.conf.jsonc", "{}\n"), ("lib/benchmarks/mem.py", "def mem_all(): pass\n"),
    ], uses: &[
        ("Suite", &["unknown called_from_outside"]), ("track_size", &["unknown called_from_outside"]), ("perf/asv/speed.py", &[]),
        ("mem_all", &["unknown called_from_outside"]), ("lost", UNREAD),
    ] },
    Sure { what: "files that tests read as data", files: &[
        ("tests/fixtures/noqa/noqa.py", "import os\nSIZE = 1\nprint(SIZE)\ndef lost(): pass\n"), ("tests/data/a.py", "def data(): pass\nprint(1)\n"), ("tests/pack/one/__init__.py", "from .sub import named\nmore = 1\n"), ("tests/pack/one/sub.py", "def named(): pass\n"), ("tests/__init__.py", "real = 1\n"),
        ("tests/fixtures/shared.py", "def helper(): pass\ndef dead(): pass\nprint(2)\n"), ("tests/test_a.py", "from tests.fixtures.shared import helper\ndef test_a(): helper()\n"),
    ], uses: &[
        ("SIZE", DATA), ("lost", DATA), ("data", DATA), ("more", DATA), ("real", UNREAD), ("tests/fixtures/noqa/noqa.py", &[]), ("dead", &["no no_use_found"]),
    ] },
    Sure { what: "a class that its own file names in a text", files: &[
        ("app/__init__.py", ""), ("app/auth.py", "class Backend: pass\nclass Lost: pass\nBACKENDS = ['app.auth.Backend']\nprint(BACKENDS)\n"), ("app/use.py", "from .auth import *\n"),
        ("jobs/a.py", "import logging\nlogger = logging.getLogger()\nlogger.info(1)\n"), ("jobs/b.py", "import logging\nlogger = logging.getLogger()\nlogger.info(1)\n"), ("jobs/c.py", "import logging\nlogger = logging.getLogger()\nlogger.info(1)\n"),
        ("moves/0001.py", "from django.db import migrations\nclass Migration(migrations.Migration): pass\n"),
    ], uses: &[
        ("Backend", &["possibly named_in_text"]), ("Lost", &["no no_use_found"]),
        ("logger", OWN), ("Migration", &["unknown called_from_outside"]),
    ] },
    Sure { what: "a broken file", files: &[
        ("a.py", "def one(): pass\ndef two(:\n    pass\n"),
    ], uses: &[("one", &["unknown syntax_error"]), ("a.py", &["unknown syntax_error"])] },
    Sure { what: "a script that nobody imports", files: &[
        ("run.py", "import helper\nhelper.go()\n"), ("helper.py", "def go(): pass\n"),
        ("dead.py", "import logging\nLOG = logging.getLogger(__name__)\ndef gone(): pass\n"),
    ], uses: &[("run.py", &["possibly does_something_itself"]), ("helper.py", &["possibly does_something_itself"]), ("dead.py", &["possibly package_without_start"])] },
];

#[test]
fn nothing_is_called_unused_that_something_may_use() {
    let wrong_in = |case: &Sure| {
        let (_folder, root) = project(case.files);
        let lists = lists(&root);
        let compare = |(thing, expected): &(&str, &[&str])| {
            let found = uses(&lists, thing);
            (found != *expected)
                .then(|| format!("{}: {thing}\n- {expected:?}\n+ {found:?}", case.what))
        };
        case.uses.iter().filter_map(compare).collect::<Vec<_>>()
    };
    let parts = CASES.chunks(CASES.len().div_ceil(4));
    let wrong: Vec<String> = thread::scope(|scope| {
        let mut started = Vec::new();
        for part in parts {
            started.push(scope.spawn(move || part.iter().flat_map(wrong_in).collect::<Vec<_>>()));
        }
        started.into_iter().flat_map(|part| part.join().unwrap()).collect()
    });
    assert!(wrong.is_empty(), "{}", wrong.join("\n\n"));
}

#[test]
fn a_list_says_what_it_takes_a_package_for() {
    let list = |classifiers: &str| {
        let manifest = format!(
            "[build-system]\nrequires = []\n[project]\nname = \"tool\"\nclassifiers = [{classifiers}]\n"
        );
        let (_folder, root) = project(&[
            ("pyproject.toml", &manifest),
            ("tool/__init__.py", "from . import text\n"),
            ("tool/text.py", "def indent(): pass\n"),
        ]);
        let answer = codemap(&root, &["query", "--recipe", "unimported-exports"]);
        (answer.out.contains("indent"), answer.err)
    };
    let (is_listed, said) = list("'Topic :: Utilities'");
    assert!(!is_listed);
    let words = "Others may install what pyproject.toml builds, so its public names are left out. If nobody does, add the classifier `Private :: Do Not Upload` there.";
    assert!(said.contains(words), "{said}");

    let (is_listed, said) = list("");
    assert!(is_listed);
    assert!(said.contains("pyproject.toml can build a package, but nothing here"), "{said}");

    let (is_listed, said) = list("'Private :: Do Not Upload'");
    assert!(is_listed);
    assert!(!said.contains("pyproject.toml"), "{said}");
}

#[test]
fn a_test_that_loads_a_file_by_its_place_is_affected() {
    let (_folder, root) = project(CASES[0].files);
    let answer = codemap(&root, &["affected", "plug.py", "--json"]);
    assert!(answer.out.contains("tests/test_load.py"), "{}", answer.out);

    let open = "import importlib\ndef load(name):\n    return importlib.import_module(name)\n";
    fs::write(root.join("open.py"), open).unwrap();
    let answer = codemap(&root, &["affected", "lost.py", "--json"]);
    let expected = "1 place loads a Python file by a name that only the running program knows, the first one is `open.py:3`.";
    assert!(answer.err.contains(expected), "{}", answer.err);
    let answer = codemap(&root, &["affected", "package.json", "--json"]);
    assert!(!answer.err.contains("only the running program"), "{}", answer.err);
}

/// `["special"] no`, for each import that nothing uses.
fn unused_imports(root: &Path, params: &str) -> (Vec<String>, String) {
    let recipe = ["query", "--json", "--recipe", "unused-imports", "--params", params];
    let answer = codemap(root, &recipe);
    let rows: Vec<Value> = serde_json::from_str(&answer.out).unwrap();
    let shown = |row: &Value| {
        let text = |key: &str| row[key].as_str().unwrap_or("-").to_owned();
        let (file, names) = (text("file_path"), text("unused_names"));
        format!("{file} {names} {} {}", text("used"), text("seen_at"))
    };
    (rows.iter().map(shown).collect(), answer.err)
}

/// Frappe has an `log_event.js` beside its `log_event.py`, and names it in a JSON file.
#[test]
fn a_module_beside_a_script_takes_no_name_away_from_it() {
    let script = ("desk/log_event/log_event.js", "export function show() {}\n");
    let module = ("desk/log_event/log_event.py", "class Event: pass\n");
    let names = ("desk/form.json", "{ \"fields\": [\"log_event\"] }\n");
    let start = [("package.json", "{ \"main\": \"app.js\" }"), ("app.js", "console.log(1);\n")];
    let uses_with = |files: &[(&str, &str)]| {
        let (_folder, root) = project(&[files, &start].concat());
        uses(&lists(&root), script.0)
    };
    assert_eq!(uses_with(&[script]), UNUSED);
    assert_eq!(uses_with(&[script, names]), [""; 0]);
    assert_eq!(uses_with(&[script, names, module]), [""; 0]);
}

#[test]
fn an_import_can_be_there_for_what_it_does() {
    let (_folder, root) = project(&[
        ("conftest.py", "from fx import special, plain\nfrom shared import other\n"),
        ("fx.py", &format!("{FIXTURE}def plain(): pass\n")),
        ("shared/__init__.py", "from fx import other\n"),
        ("registry.py", "handlers = []\ndef register(f):\n    handlers.append(f)\n"),
        (
            "effects.py",
            "from registry import register\n@register\ndef on_start(): pass\ndef more(): pass\n",
        ),
        (
            "app.py",
            "import effects\nimport quiet\nfrom registry import handlers\nprint(handlers)\n",
        ),
        ("part.py", "from effects import more, on_start\nmore()\n"),
        (
            "quiet.py",
            "import logging\nLOG = logging.getLogger()\nif __name__ == '__main__':\n    LOG.info(1)\n",
        ),
        ("own.py", "import quiet\ndef get(name):\n    return globals()[name]\n"),
        ("own2.py", "import sys\nimport registry\nsys.modules[__name__] = registry\n"),
        (
            "test_gone.py",
            "import pytest, warnings\ndef test_a(self):\n    with pytest.raises(ImportError):\n        import quiet\n    with self.assertWarns(Warning) as seen, open('a'):\n        from fx import plain\n    with warnings.catch_warnings():\n        if seen:\n            import registry\n    with open('b'):\n        import quiet as lost\n",
        ),
        ("tests/fixtures/noqa.py", "import quiet\n"),
        (
            "kept2.py",
            "import registry  # ruff: ignore[unused-import]\nimport quiet  # not needed any more\n",
        ),
        ("kept3.py", "# ruff: noqa: F401\nimport registry\n"),
        ("kept4.py", "# pylint: disable=W0611\nimport registry\n"),
        ("kept6.py", "import registry    # pyflakes:ignore\n"),
        (
            "kept7.py",
            "import registry  # NOQA:f401\nfrom typing import Dict\nfrom typing import List\na = {}  # type: Dict\n",
        ),
        (
            "compat.py",
            "from io import StringIO\nfrom json import dumps, loads\nif StringIO:\n    from os import sep\nelse:\n    from posixpath import sep\n",
        ),
        (
            "compat_use.py",
            "import compat\nfrom compat import StringIO, sep\nprint(StringIO, sep, compat.loads)\n",
        ),
        ("offers/__init__.py", "from json import dumps\n"),
        ("setup.cfg", "[flake8]\nper-file-ignores =\n    linted.py:F401\n"),
        ("linted.py", "from json import dumps\n"),
        ("shapes_in.py", "class Map:\n    from json import dumps as shown\n"),
        ("{{app}}/web.py", "from json import dumps\n"),
        ("broken.py", "from json import dumps\ndef (:\n"),
        (
            "closed2/__init__.py",
            "__all__ = []\ntry:\n    if 1 > 0:\n        __all__ += ['dumps']\nexcept ValueError: pass\nif 1 > 0:\n    from json import dumps, loads\n",
        ),
        ("ios/sitecustomize.py", "import _cross\n"),
        ("kept8.py", "import registry  # noqa: the tests need it\n"),
        ("test_loads.py", "def test_it():\n    \"\"\"It loads.\"\"\"\n    import registry\n"),
        ("tests/functional/odd.py", "from json import dumps\ndef test_a(): pass\n"),
        ("closed/__init__.py", "from json import dumps, loads\n__all__ = ['loads']\n"),
        ("kept5.py", "import registry  # pylint: disable=cyclic-import, unused-import\n"),
        ("lint.py", "import registry  # pylint: disable=cyclic-import\n"),
        ("used.py", "import quiet, registry\nglobals().update(quiet.LOG, a=registry.handlers)\n"),
        ("pack/__init__.py", "from pack._v import __version__\nfrom fx import _own\n"),
        ("pack/_v.py", "__version__ = '1'\n"),
        (
            "shown.py",
            "\"\"\"\n    >>> handlers.append(1)\n\"\"\"\nfrom registry import handlers\nfrom registry import register\n",
        ),
        (
            "kept.py",
            "import quiet as quiet\nfrom fx import (  # noqa: E501,F401\n    plain,\n)\nfrom registry import (\n    register,  # noqa\n)\nimport registry  # noqa: E501\n",
        ),
    ]);
    let certain = [
        r#"app.py ["quiet"] no -"#,
        r#"closed/__init__.py ["dumps"] no -"#,
        r#"closed2/__init__.py ["loads"] no -"#,
        r#"compat.py ["dumps"] no -"#,
        r#"conftest.py ["plain"] no -"#,
        r#"kept.py ["registry"] no -"#,
        r#"kept2.py ["quiet"] no -"#,
        r#"kept7.py ["List"] no -"#,
        r#"lint.py ["registry"] no -"#,
        // The module is loaded anyway.
        r#"part.py ["on_start"] no -"#,
        r#"shown.py ["register"] no -"#,
        r#"test_gone.py ["lost"] no -"#,
    ];
    let (rows, said) = unused_imports(&root, "in_file=");
    assert_eq!(rows, certain);
    let left_out =
        r#""count":9,"why":{"passed_on":3,"test_data":3,"runs_when_loaded":2,"syntax_error":1}"#;
    assert!(said.contains(left_out), "{said}");
    let (rows, _) = unused_imports(&root, "include_uncertain=1");
    assert_eq!(rows[0], r#"app.py ["effects"] possibly effects.py"#);
    assert_eq!(rows.len(), 21);
    assert!(
        rows.contains(&r#"tests/fixtures/noqa.py ["quiet"] possibly -"#.to_owned()),
        "{rows:#?}"
    );
}

#[test]
fn an_import_can_be_there_for_a_type() {
    let (_folder, root) = project(&[
        (
            "types_for_all.py",
            "from typing import Any, Dict, List\nfrom json import dumps\nprint(dumps(1))\n",
        ),
        ("only_types.py", "from typing import Dict\nfrom json import dumps\n"),
        (
            "generic.py",
            "from typing import Any, List, Mapping, Sequence, Set\nclass A[T: Sequence]: pass\ndef f[U: 'Set'](one: U): pass\ntype B[V: Any] = list[V]\nclass C:\n    def g[W: Mapping](self): pass\n",
        ),
        (
            "types_only.py",
            "from typing import Callable, Iterable, NewType, Sequence, Set, TypeAlias, TypeVar, Dict\nA: TypeAlias = 'Callable[[], None]'\nB: TypeAlias = Iterable['Sequence']\nC = TypeVar('C', bound='Set')\nD = NewType('D', 'missing')\nfrom typing import Union, Any, Match\nE = Union['Any', None]\n",
        ),
    ]);
    let (rows, said) = unused_imports(&root, "in_file=");
    let certain = [
        r#"generic.py ["List"] no -"#,
        r#"types_only.py ["Dict"] no -"#,
        r#"types_only.py ["Match"] no -"#,
    ];
    assert_eq!(rows, certain);
    assert!(said.contains(r#""count":3,"why":{"passed_on":3}"#), "{said}");
}

#[test]
fn impact_knows_what_python_calls_by_itself() {
    let (_folder, root) = project(&[
        (
            "shapes.py",
            "class Widget:\n    def __init__(self): self.x = 1\n    def __call__(self): return 9\n    def __iter__(self): return iter([1])\n",
        ),
        (
            "disp.py",
            "from functools import singledispatch, cache\n@singledispatch\ndef handle(x): return 'base'\n@handle.register\ndef handle_int(x: int): return 'int'\n@cache\ndef lost(): pass\n",
        ),
        (
            "app.py",
            "import disp\nfrom shapes import Widget\ndisp.handle(1)\ndef main():\n    w = Widget()\n    print(w(), list(w))\ndef start():\n    main()\n",
        ),
    ]);
    let impact = |name: &str| codemap(&root, &["impact", name, "--direction", "up"]).out;
    let no_place = "codemap knows of no place that may call it";
    for (name, expected) in [
        ("__call__", "Python calls `__call__` by itself, as for `thing()`"),
        ("Widget.__iter__", "`impact Widget` lists the places that use the class."),
        ("handle_int", "The decorator `@handle.register` (disp.py:4) gets the function"),
    ] {
        let answer = impact(name);
        assert!(answer.contains(expected) && !answer.contains(no_place), "{name}: {answer}");
    }
    let answer = impact("__init__");
    assert!(answer.contains("1 direct caller") && answer.contains("main"), "{answer}");
    assert!(answer.contains("start"), "{answer}");
    assert!(impact("lost").contains(no_place), "{}", impact("lost"));
}

#[test]
fn a_file_in_an_older_encoding_is_read() {
    let (_folder, root) = project(&[]);
    let bytes = b"# -*- coding: latin-1 -*-\ndef caf\xe9(): pass\n";
    fs::write(root.join("a.py"), bytes).unwrap();
    let answer = codemap(&root, &["query", "--json", "SELECT name FROM symbols"]);
    assert_eq!(answer.out, "[{\"name\":\"café\"}]\n");
    assert!(!answer.err.contains("Parse error"), "{}", answer.err);
    assert!(codemap(&root, &["show", "café"]).out.contains("a.py:2-2"));
}
