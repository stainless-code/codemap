//! What `changes` says of something that is gone, if codemap knows of no use and still
//! can't be sure.

use crate::repository::Project;

const PYTHON: (&str, &str) = (".codemap/config.json", "{ \"python\": true }");
const UNUSED: &str =
    "Removed, and no file outside this change used or imported them, tests included: ";

/// The names that nobody used for certain, and the lines about the others.
fn removed(files: &[(&str, &str)], after: &[(&str, &str)]) -> (String, Vec<String>) {
    let project = Project::new(files);
    project.write(after);
    let text = project.codemap(&["changes", "--base", "HEAD"]).out;
    let unused = text.split('\n').find_map(|line| line.strip_prefix(UNUSED)).unwrap_or_default();
    let open = text.split_once("Removed, but may still be used:\n\n");
    let open = open.map_or("", |(_, rest)| rest.split("\n\n").next().unwrap());
    let lines = open.split('\n').filter(|line| !line.is_empty()).map(str::to_owned).collect();
    (unused.to_owned(), lines)
}

const CORE: &str = "import logging


class App:
    x = 1

    @property
    def options(self):
        return 1

    def process_resource(self, req):
        return req

    def on_click(self):
        return 2

    def __len__(self):
        return 2

    def __rich_repr__(self):
        return 2

    def __schema__(self):
        return 2

    def _on_key(self):
        return 2

    def _alone(self):
        return 2

    @app.keep
    def kept(self):
        return 2

    def lonely(self):
        return self.x


class Log(logging.Handler):
    x = 1

    def emit(self, record):
        return record
";

#[test]
fn a_member_of_python_that_something_may_use() {
    let run = "def run(part, event):
    getattr(part, \"process_resource\", None)
    getattr(part, f\"on_{event}\")
    getattr(part, f\"_{event}\")
    getattr(part, \"__schema__\")
    row = {}
    return row[\"lonely\"]
";
    let look = "def look(client, other):\n    client.options\n    return client.options\n\n\ndef again(client):\n    return client.options, client.options\n";
    let files = [
        PYTHON,
        ("app/__init__.py", ""),
        ("app/core.py", CORE),
        ("app/run.py", run),
        ("app/look.py", look),
        ("tests/test_look.py", "def test_look(client):\n    assert client.options\n"),
    ];
    let core =
        "import logging\n\n\nclass App:\n    x = 1\n\n\nclass Log(logging.Handler):\n    x = 1\n";
    let (unused, open) = removed(&files, &[("app/core.py", core)]);
    assert_eq!(unused, "`App._alone`, `App.lonely`.");
    assert_eq!(
        open,
        [
            "- `App.options`: only the name fits in `app/look.py:2`, `app/look.py:3`, `app/look.py:7` and 1 more",
            "- `App.kept`: the decorator `@app.keep` got it",
            "- `App.process_resource`: a text may be its name, as for `getattr` or in a template, in `app/run.py:2`",
            "- `App.on_click`: a text may be its name, as for `getattr` or in a template, in `app/run.py:3`",
            "- `App.__len__`: Python calls it by itself",
            "- `App.__rich_repr__`: a package may ask for a name like this",
            "- `App.__schema__`: a text may be its name, as for `getattr` or in a template, in `app/run.py:5`",
            "- `App._on_key`: a text may be its name, as for `getattr` or in a template, in `app/run.py:4`",
            "- `Log.emit`: its class extends `Handler`, which isn't in the project",
        ]
    );
}

/// A property that its own file still reads, from an object that nobody knows.
#[test]
fn a_member_that_a_changed_file_still_reads() {
    let core = |options: &str| {
        format!("class App:\n    x = 1\n{options}\n\ndef show(req):\n    return req.app.options\n")
    };
    let options = "\n    @property\n    def options(self):\n        return 1\n";
    let (unused, open) = removed(&[PYTHON, ("app.py", &core(options))], &[("app.py", &core(""))]);
    assert_eq!(unused, "");
    assert_eq!(open, ["- `App.options`: only the name fits in `app.py:6`"]);
}

/// The lists of unused code know who may use these.
#[test]
fn a_function_that_a_tool_or_a_text_may_use() {
    let files = [
        PYTHON,
        ("app/__init__.py", ""),
        (
            "app/core.py",
            "def used():\n    return 1\n\n\ndef _reload():\n    return 1\n\n\ndef lost():\n    return 1\n",
        ),
        ("app/run.py", "from app.core import used\n\nused()\n"),
        (
            "tests/test_core.py",
            "CODE = \"\"\"\nfrom app import core\ncore._reload()\n\"\"\"\n\n\ndef test_a():\n    assert CODE\n",
        ),
        ("docs/conf.py", "project = \"x\"\nextensions = [\"ext\"]\n"),
        ("docs/ext.py", "def setup(app):\n    return {}\n"),
        ("mkdocs.yml", "site_name: x\nhooks:\n  - docs/hooks.py\n"),
        ("docs/hooks.py", "def on_config(config):\n    return config\n"),
        ("tools/fix.py", "def fix():\n    return 1\n"),
    ];
    let gone =
        [("app/core.py", ""), ("docs/ext.py", ""), ("docs/hooks.py", ""), ("tools/fix.py", "")];
    let (unused, open) = removed(&files, &gone);
    assert_eq!(unused, "`lost`.");
    assert_eq!(
        open,
        [
            "- `_reload`: a text may be its name, as for `getattr` or in a template, in `tests/test_core.py:3`",
            "- `setup`: a tool may ask for it by its name, see `docs/conf.py:2`",
            "- `on_config`: nothing imports its file, so something else may load it, see `mkdocs.yml:3`",
            "- `fix`: nothing imports its file, so something else may load it",
        ]
    );
}

/// That others can install the package is no use in the project.
#[test]
fn a_function_of_a_public_package_is_unused_here() {
    let files = [
        PYTHON,
        (
            "pyproject.toml",
            "[build-system]\nrequires = []\n[project]\nname = \"shop\"\nclassifiers = [\"Programming Language :: Python\"]\n",
        ),
        ("shop/__init__.py", ""),
        ("shop/cart.py", "def used():\n    return 1\n\n\ndef lost():\n    return 1\n"),
        ("shop/run.py", "from shop.cart import used\n\nused()\n"),
    ];
    let after = [("shop/cart.py", "def used():\n    return 1\n")];
    assert_eq!(removed(&files, &after), ("`lost`.".to_owned(), Vec::new()));
}

#[test]
fn a_member_of_typescript_that_other_code_reads() {
    let store = |members: &str| {
        format!(
            "export class Store {{\n  x = 1;\n{members}}}\nexport class Other {{\n  get size() {{\n    return 1;\n  }}\n}}\n"
        )
    };
    let members = "  get size() {\n    return 1;\n  }\n  get count() {\n    return 1;\n  }\n  save() {\n    return 1;\n  }\n  lost() {\n    return 1;\n  }\n  #own() {\n    return 1;\n  }\n";
    let read = "import { Other, Store } from './store';
export const read = (store: Store) => store.count;
export const other = (other: Other) => other.size;
export const hand = (thing: any) => [1].map(thing.save);
";
    let files = [("src/store.ts", &*store(members)), ("src/read.ts", read)];
    let (unused, open) = removed(&files, &[("src/store.ts", &store(""))]);
    assert_eq!(unused, "`Store.size`, `Store.lost`, `Store.#own`.");
    assert_eq!(
        open,
        [
            "- `Store.count`: used on an object of its class in `src/read.ts:2`",
            "- `Store.save`: only the name fits in `src/read.ts:4`",
        ]
    );
}

/// A template of Django or Jinja names a member without an import.
#[test]
fn a_member_that_only_a_template_reads() {
    let order = "class Order:\n    x = 1\n\n    @property\n    def total(self):\n        return 1\n\n    def lines(self):\n        return 1\n\n    def lost(self):\n        return 1\n";
    let files = [
        PYTHON,
        ("shop/order.py", order),
        ("shop/views.py", "import jinja2\n\nprint(jinja2)\n"),
        (
            "shop/templates/order.html",
            "{{ order.total }} order.lost\n{% for one in order.lines %}{{ one }}{% endfor %}\n",
        ),
    ];
    let (unused, open) = removed(&files, &[("shop/order.py", "class Order:\n    x = 1\n")]);
    assert_eq!(unused, "`Order.lost`.");
    assert_eq!(
        open,
        [
            "- `Order.total`: a text may be its name, as for `getattr` or in a template, in `shop/templates/order.html:1`",
            "- `Order.lines`: a text may be its name, as for `getattr` or in a template, in `shop/templates/order.html:2`",
        ]
    );
    let project = Project::new(&files);
    let impact = |name: &str| project.codemap(&["impact", name]).out;
    let asked = "1 line may ask for it by its name, as `getattr` or a template does: shop/templates/order.html:";
    assert!(impact("Order.total").contains(&format!("{asked}1")), "{}", impact("Order.total"));
    assert!(impact("Order.lines").contains(&format!("{asked}2")), "{}", impact("Order.lines"));
    assert!(impact("Order.lost").contains("codemap knows of no place that may call it."));
}

#[test]
fn a_method_or_a_function_of_go_that_something_may_use() {
    let kept = "package app\n\ntype T struct{}\n";
    let gone = "
func (T) InPlace() {}

func (T) ByName() {}

func (T) InFile() string { return \"\" }

func (T) InCode() string { return \"\" }

func (T) Nowhere() {}

func (T) String() string { return \"\" }

//export add
func add() {}

func inAssembly() {}

func lost() {}
";
    let run = "package web

import \"reflect\"

const page = `<p>{{.InCode}}</p>`

func Run(x any) string {
\tx.(interface{ InPlace() }).InPlace()
\treflect.ValueOf(x).MethodByName(\"ByName\").Call(nil)
\treturn page
}
";
    let files = [
        ("go.mod", "module ex.com/a\n\ngo 1.22\n"),
        ("app/t.go", &*format!("{kept}{gone}")),
        ("app/add.s", "TEXT ·x(SB), 0, $0\n\tCALL ·inAssembly(SB)\n"),
        ("web/run.go", run),
        ("web/page.tmpl", "<p>{{.InFile}}</p>\n"),
    ];
    let (unused, open) = removed(&files, &[("app/t.go", kept)]);
    assert_eq!(unused, "`T.Nowhere`, `lost`.");
    assert_eq!(
        open,
        [
            "- `T.InPlace`: only the name fits in `web/run.go:8`",
            "- `T.ByName`: a text names it, as in a template or `MethodByName`, in `web/run.go:9`",
            "- `T.InFile`: a text names it, as in a template or `MethodByName`, in `web/page.tmpl:1`",
            "- `T.InCode`: a text names it, as in a template or `MethodByName`, in `web/run.go:5`",
            "- `T.String`: `fmt.Stringer` has a method like this",
            "- `add`: code that isn't Go, or the linker, may call it",
            "- `inAssembly`: code that isn't Go, or the linker, may call it, see `app/add.s:2`",
        ]
    );
}
