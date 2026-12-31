//! What `impact` says of something in Python that no code of the project names, but
//! that a package, a tool or somebody else uses.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;

use project::codemap;

const NOBODY: &str = "codemap knows of no";

/// Checks what the answer about each name has in it. Nothing if nobody uses it.
fn check(files: &[(&str, &str)], names: &[(&str, Option<&str>)]) {
    let (_folder, root) = project::make(true);
    let config = [(".codemap/config.json", r#"{"python":true}"#)];
    for (path, text) in files.iter().chain(&config) {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    for (name, expected) in names {
        let answer = codemap(&root, &["impact", name, "--direction", "up"]).out;
        let is_open = !answer.contains(NOBODY);
        assert_eq!(is_open, expected.is_some(), "{name}: {answer}");
        assert!(expected.is_none_or(|expected| answer.contains(expected)), "{name}: {answer}");
    }
}

#[test]
fn a_class_of_a_package_calls_methods_of_a_class_below() {
    let views = "import discord
from abc import ABC
class Pick(ABC, discord.ui.Select):
    async def callback(self, i): pass
class Low(Pick):
    def deep(self): pass
class Lost(ValueError):
    def why(self): pass
@dataclass
class Plain:
    def show(self): pass
@app.keep
class Kept:
    def run(self): pass
print(Pick(), Low(), Lost(), Plain(), Kept())
";
    let select = "extends `Select`, whose code isn't in the index and may call";
    let names = [
        ("Pick.callback", Some(select)),
        ("Low.deep", Some(select)),
        ("Lost.why", None),
        ("Plain.show", None),
        ("Kept.run", Some("the decorator `@app.keep` in views.py:12 gets `Kept`")),
    ];
    check(&[("views.py", views)], &names);
}

#[test]
fn a_test_tool_runs_what_is_called_like_a_test() {
    let of_pytest = "def test_sum(): pass
class TestSum:
    def setup_method(self): pass
    def test_more(self): pass
    def lost(self): pass
";
    let of_unittest = "import unittest
class Sums(unittest.TestCase):
    def setUp(self): pass
    def test_one(self): pass
";
    let names = [
        ("test_sum", Some("`pytest` finds `test_sum` by its name and runs it")),
        ("TestSum.setup_method", Some("`pytest` finds `setup_method`")),
        ("TestSum.test_more", Some("`pytest` finds `test_more`")),
        ("TestSum.lost", None),
        ("Sums.setUp", Some("extends `TestCase`")),
        ("Sums.test_one", Some("`unittest` finds `test_one`")),
    ];
    check(&[("test_sum.py", of_pytest), ("test_unit.py", of_unittest)], &names);
}

/// The lists of unused code know these reasons.
#[test]
fn something_that_a_list_does_not_call_unused() {
    let files = [
        ("migrations/001_users.py", "revision = '001'\ndef upgrade(): pass\n"),
        ("shop/__init__.py", ""),
        ("shop/cache.py", "class DiskPolicy: pass\ndef lost(): pass\ndef used(): pass\n"),
        ("shop/settings.py", "POLICY = 'shop.cache.DiskPolicy'\n"),
        (
            "app.py",
            "from shop import settings\nfrom shop.cache import used\nused(settings.POLICY)\n",
        ),
    ];
    let not_imported = Some("nothing imports its file, and what else loads it may use");
    let names = [
        ("upgrade", not_imported),
        ("revision", not_imported),
        ("DiskPolicy", Some("a text names `DiskPolicy`, see shop/settings.py:1")),
        ("lost", None),
    ];
    check(&files, &names);
    let published = (
        "pyproject.toml",
        "[build-system]\nrequires = []\n[project]\nname = \"shop\"\nclassifiers = [\"Programming Language :: Python\"]\n",
    );
    let files: Vec<_> = files.into_iter().chain([published]).collect();
    check(&files, &[("lost", Some("others can install the package that pyproject.toml builds"))]);
}

/// The link leads to the method of the type that is written, and another one runs.
#[test]
fn a_value_of_a_class_below_the_written_type() {
    let files = [
        (
            "stores.py",
            "class Store:\n    def save(self): pass\nclass Fast(Store):\n    def save(self): pass\n",
        ),
        (
            "app.py",
            "from stores import Fast, Store\ndef run():\n    store: Store = Fast()\n    store.save()\n",
        ),
    ];
    let expected = "1 caller calls an interface or a base class of it and may run another class";
    check(&files, &[("Store.save", None), ("Fast.save", None)]);
    let (_folder, root) = project::make(true);
    for (path, text) in files.iter().chain(&[(".codemap/config.json", r#"{"python":true}"#)]) {
        fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
        fs::write(root.join(path), text).unwrap();
    }
    let answer = codemap(&root, &["impact", "Fast.save", "--direction", "up"]).out;
    assert!(answer.contains(expected) && answer.contains("4 run"), "{answer}");
}

/// `getattr` finds a method by a text, or by one that the code puts together.
#[test]
fn a_method_that_code_asks_for_by_its_name() {
    let app = "from abc import abstractmethod
class App:
    @property
    def router_options(self): pass
    @property
    def lost_options(self): pass
    @abstractmethod
    def process_resource(self, req): pass
    def on_click(self): pass
    def click_handler(self): pass
    def save(self): pass
    def _run(self): pass
    def _on_key(self): pass
    def __rich_repr__(self): pass
    def lonely(self): pass
";
    let run = "def run(part, name, row):
    getattr(part, \"process_resource\", None)
    getattr(part, f\"on_{row.kind}\")
    getattr(part, name + \"_handler\")
    getattr(part, name)
    getattr(part, f\"_{row.kind}\")
    return row[\"lonely\"], row.get(\"save\")
def look(client):
    return client.router_options
";
    let asked = |line: u32| {
        format!("1 line may ask for it by its name, as `getattr` or a template does: run.py:{line}")
    };
    let [resource, click, handler, private] = [2, 3, 4, 6].map(asked);
    let names = [
        ("App.process_resource", Some(&*resource)),
        ("App.on_click", Some(&*click)),
        ("App.click_handler", Some(&*handler)),
        ("App.save", None),
        ("App._run", None),
        ("App._on_key", Some(&*private)),
        ("App.__rich_repr__", Some("is a name that others ask an object for")),
        ("App.lonely", None),
        ("App.lost_options", None),
        ("App.router_options", Some("The name is used in 1 line of 1 file. Only the name fits")),
    ];
    check(&[("app.py", app), ("run.py", run)], &names);

    // `@property` and the like call nothing behind anybody's back.
    let (_folder, root) = project::make(true);
    for (path, text) in
        [("app.py", app), ("run.py", run), (".codemap/config.json", r#"{"python":true}"#)]
    {
        fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
        fs::write(root.join(path), text).unwrap();
    }
    for name in ["App.router_options", "App.lost_options", "App.process_resource"] {
        let answer = codemap(&root, &["impact", name]).out;
        assert!(!answer.contains("decorator"), "{answer}");
    }
}
