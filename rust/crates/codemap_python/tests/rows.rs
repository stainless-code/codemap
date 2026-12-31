//! What a small file becomes. Whole projects are in
//! `scripts/known-answers/python`.

use codemap_db::rows::{Read, Rows, Table};
use codemap_python::{Modules, NoModules, extract, names_of_module, outline};

/// The values of each row, with `-` for none.
fn rows<const N: usize>(source: &str, table: Table, columns: [&str; N]) -> Vec<String> {
    rows_among(source, &NoModules, table, columns)
}

fn rows_among<const N: usize>(
    source: &str,
    modules: &dyn Modules,
    table: Table,
    columns: [&str; N],
) -> Vec<String> {
    let mut rows = Rows::default();
    extract(source, "app/a.py", &mut rows, &|rows, _| rows.text("app/a.py"), false, modules);
    let shown = |value: Read| {
        let text = value.text().map(ToOwned::to_owned);
        text.or_else(|| value.number().map(|one| one.to_string())).unwrap_or_else(|| "-".to_owned())
    };
    rows.read(table, columns).map(|row| row.map(shown).join(" ")).collect()
}

const STORE: &str = r"
import os
from ..models import User as U
from .db import *

LIMIT = 3

@cache
async def fetch(url: str, *, retries=3) -> bytes:
    for _ in range(retries):
        if url and retries:
            await client.get(url)

class Store(base.Base, Generic[T]):
    size: int = 0

    @property
    def name(self):
        return self._name

    def save(self, x):
        def inner():
            return x
        return inner()
";

#[test]
fn declarations() {
    let columns = ["kind", "parent_name", "name", "line_start", "line_end", "name_line"];
    let expected = [
        "const - LIMIT 6 6 6",
        "function - fetch 8 12 9",
        "class - Store 14 24 14",
        "property Store size 15 15 15",
        "getter Store name 17 19 18",
        "method Store save 21 24 21",
        "function save inner 22 23 22",
    ];
    assert_eq!(rows(STORE, Table::Symbols, columns), expected);

    let of_functions = ["name", "complexity", "cognitive_complexity", "is_async", "return_type"];
    let found = rows(STORE, Table::Symbols, of_functions);
    assert_eq!(found[1], "fetch 4 4 1 bytes");
    assert_eq!(found[5], "save 1 0 0 -");
}

#[test]
fn calls_and_imports_are_as_they_are_written() {
    let columns = ["caller_name", "callee_name", "line_start"];
    let calls = rows(STORE, Table::Calls, columns);
    let expected = ["fetch cache 8", "fetch range 10", "fetch client.get 12", "save inner 24"];
    assert_eq!(calls, expected);
    let imports = rows(STORE, Table::Imports, ["source", "line_number"]);
    assert_eq!(imports, ["os 2", "..models 3", ".db 4"]);
    let names = rows(STORE, Table::ImportSpecifiers, ["imported_name", "local_name", "kind"]);
    assert_eq!(names, ["* os namespace", "User U named", "* * namespace"]);
    let bases = rows(STORE, Table::TypeHeritage, ["base_simple_name", "resolution_kind"]);
    assert_eq!(bases[0], "Base qualified-unresolved");
}

/// Names and where the search for each begins, without members.
fn uses(source: &str) -> Vec<String> {
    let all = rows(source, Table::References, ["name", "scope_local_id", "kind"]);
    let without_members = all.iter().filter_map(|row| row.strip_suffix(" value"));
    without_members.map(str::to_owned).collect()
}

/// A name that a block binds anywhere belongs to it, so the import isn't meant.
#[test]
fn a_variable_hides_what_has_its_name() {
    for hidden in [
        "def f(helper): return helper()",
        "def f(*helper): return helper()",
        "def f():\n    helper()\n    helper = 1",
        "def f():\n    for helper in []: helper()",
        "def f():\n    with a() as helper: helper()",
        "def f():\n    try: pass\n    except E as helper: helper()",
        "def f():\n    if (helper := a()): helper()",
        "def f():\n    [0 for x in y if (helper := x)]\n    helper()",
        "def f(x):\n    match x:\n        case {'a': helper}: helper()",
        "def f(helper):\n    def g(): return helper()",
        "def f(a): return [helper() for helper in a]",
        "def f(a): return {k: helper() for k, helper in a}",
        "f = lambda helper: helper()",
        "[helper() for helper in a]",
    ] {
        let source = format!("from util import helper\n{hidden}\n");
        let used = uses(&source);
        assert!(!used.iter().any(|name| name.starts_with("helper ")), "{hidden}: {used:?}");
        let scopes = rows(&source, Table::Calls, ["callee_name", "scope_local_id"]);
        assert!(scopes.contains(&"helper -".to_owned()), "{hidden}: {scopes:?}");
    }
    for seen in [
        "def f(a): return helper()",
        "def f(a=helper()): pass",
        "def f(helper=helper()): pass",
        "def f():\n    global helper\n    helper = 1\n    helper()",
        "def f():\n    [helper for helper in []]\n    helper()",
        "[x for x in helper() for helper in x]",
        "class A:\n    helper = 1\n    def f(self): return helper()",
        "def f():\n    def g(helper): pass\n    helper()",
        "@helper\ndef f(helper): pass",
    ] {
        let source = format!("from util import helper\n{seen}\n");
        let used = uses(&source);
        assert!(used.iter().any(|name| name.starts_with("helper ")), "{seen}: {used:?}");
        let scopes = rows(&source, Table::Calls, ["callee_name", "scope_local_id"]);
        let is_called =
            scopes.iter().any(|call| call.starts_with("helper ") && !call.ends_with('-'));
        assert!(is_called, "{seen}: {scopes:?}");
    }
}

#[test]
fn an_annotation_uses_names_also_in_quotes() {
    let source = "def f(a: 'A | list[B.C]', b: Literal['D'], c: Annotated[E, g(h)]) -> 'F': ...\n";
    let used = rows(source, Table::References, ["name", "kind"]);
    let expected = [
        "A type",
        "list type",
        "C member",
        "B type",
        "Literal type",
        "Annotated type",
        "E type",
        "g value",
        "h value",
        "F type",
    ];
    let mut used = used;
    let mut expected = expected.map(ToOwned::to_owned).to_vec();
    used.sort_unstable();
    expected.sort_unstable();
    assert_eq!(used, expected);
}

#[test]
fn a_type_in_quotes_counts_in_the_value_of_a_variable() {
    for (source, expected) in [
        (
            "A = Union['B', Dict[str, 'C'], t.Callable[['D'], None]]\n",
            "B C Callable D Dict Union str t",
        ),
        ("A: TypeAlias = \"Box[B, List[C]]\"\n", "B Box C List TypeAlias"),
        ("A: TypeAlias = Box['B', List['C']]\n", "B Box C List TypeAlias"),
        ("a = b['c'], Literal['d'], os.environ['HOME']\n", "Literal b environ os"),
    ] {
        let mut used = rows(source, Table::References, ["name"]);
        used.retain(|name| name != "A" && name != "a");
        used.sort_unstable();
        assert_eq!(used.join(" "), expected, "{source}");
    }
}

/// The app has the modules `pkg.util` and `pkg.deep.er`.
struct App;

impl Modules for App {
    fn brings_module(&self, package: &str, name: &str) -> bool {
        matches!((package, name), ("pkg" | ".", "util") | ("pkg.deep", "er"))
    }
}

#[test]
fn an_import_has_a_row_for_each_module_that_it_brings() {
    let source = "from pkg import run, util as u, stop\nfrom . import util\nimport pkg.util, pkg.deep.er as er\npkg.echo(pkg.util.load, er)\n";
    let columns = ["source", "specifiers", "line_number"];
    let expected = [
        "pkg [\"run\",\"stop\"] 1",
        "pkg.util [\"* as u\"] 1",
        ".util [\"* as util\"] 2",
        "pkg.util [\"* as pkg.util\"] 3",
        "pkg.deep.er [\"* as er\"] 3",
        // `import pkg.util` binds `pkg`, and the code takes something else from it.
        "pkg [\"* as pkg\"] 3",
    ];
    assert_eq!(rows_among(source, &App, Table::Imports, columns), expected);
    let names = rows_among(source, &App, Table::References, ["name", "kind"]);
    assert_eq!(names, ["echo member", "pkg value", "load member", "pkg.util value", "er value"]);
    let exports = rows_among(
        source,
        &App,
        Table::Exports,
        ["name", "re_export_source", "re_export_imported_name"],
    );
    assert_eq!(
        exports,
        [
            "run pkg run",
            "u pkg.util -",
            "stop pkg stop",
            "util .util -",
            "pkg pkg -",
            "er pkg.deep.er -"
        ]
    );
}

#[test]
fn a_module_offers_what_it_has_at_the_end() {
    let offers = |source: &str| {
        rows(source, Table::Exports, ["name", "kind", "re_export_source", "line_start"])
    };
    for (source, expected) in [
        ("def a(): ...\ndef a(): ...", &["a value - 2"][..]),
        ("_a = 1\nB = 2\ntype C = int", &["_a internal - 1", "B value - 2", "C type - 3"]),
        ("__all__ = ['_a']\n_a = 1", &["__all__ internal - 1", "_a value - 2"]),
        (
            "from x import a\nfrom x import b as b\nimport c",
            &["a internal x 1", "b re-export x 2", "c internal c 3"],
        ),
        (
            "from x import a\n__all__ = []\n__all__ += ['a']",
            &["a re-export x 1", "__all__ internal - 2"],
        ),
        ("from x import *", &["* re-export x 1"]),
        // The later one is always there.
        ("from x import a\na = wrap(a)", &["a value - 2"]),
        // One of them is there, and the module declares it in case the import fails.
        ("try:\n    from x import a\nexcept ImportError:\n    a = None", &["a internal x 2"]),
        (
            "try:\n    from x import a\nexcept ImportError:\n    def a(): ...",
            &["a internal x 2", "a value - 4"],
        ),
        (
            "try:\n    from x import a\nexcept ImportError:\n    from y import a",
            &["a internal x 2", "a internal y 4"],
        ),
        ("a = None\nif b:\n    from x import a", &["a internal x 3"]),
        ("if b:\n    a = 1\nelse:\n    a = 2\na = 3", &["a value - 2"]),
    ] {
        assert_eq!(offers(source), expected, "{source}");
    }
    let names = names_of_module("from . import a\nfrom .b import c\nd = 1\n");
    let expected = [("a", Some(".")), ("c", Some(".b")), ("d", None)];
    let expected = expected.map(|(name, source)| (name.to_owned(), source.map(str::to_owned)));
    assert_eq!(names, expected);
}

#[test]
fn a_method_knows_the_class_of_its_object() {
    let source = "class A(B):\n    def f(self):\n        self.g()\n        def inner(): self.h()\n        super().f()\n        self.data.i()\n    @classmethod\n    def make(cls): cls.g()\n    @staticmethod\n    def s(self): self.g()\ndef f(self): self.g()\n";
    let calls = rows(source, Table::Calls, ["callee_name", "this_class_scope_id"]);
    let expected = [
        "self.g 1",
        "self.h 1",
        "super().f 1",
        "super -",
        "self.data.i 1",
        "cls.g 1",
        "self.g -",
        "self.g -",
    ];
    assert_eq!(calls, expected);
}

/// What a web server hands on as `environ` is a request.
#[test]
fn variables_of_the_environment_come_from_os() {
    let variables = |source| rows(source, Table::RuntimeMarkers, ["kind", "detail"]);
    let by_module = "import os\na = os.environ['HOME']\nb = os.getenv(\"USER\", '')\n";
    assert_eq!(variables(by_module), ["process-env HOME", "process-env USER"]);
    let by_name = "from os import environ\na = environ.get('HOME')\n";
    assert_eq!(variables(by_name), ["process-env HOME"]);
    let request = "def app(environ, start):\n    return environ['PATH_INFO'], environ.get('X')\n";
    assert_eq!(variables(request).len(), 0);
}

#[test]
fn a_mistake_costs_only_what_is_around_it() {
    let source = "def first():\n    pass\n\ndef broken(:\n    pass\n\ndef last():\n    pass\n";
    let names = rows(source, Table::Symbols, ["name"]);
    assert_eq!(names, ["first", "broken", "last"]);
    assert_eq!(rows(source, Table::ParseErrors, ["line"])[0], "4");
    assert_eq!(outline(source, "app/a.py"), None);
}

#[test]
fn deep_nesting_ends_neither_the_process_nor_silently() {
    let nested = |levels: usize| {
        format!("def f():\n    return {}1{}\n", "(".repeat(levels), ")".repeat(levels))
    };
    let read = nested(20_000);
    assert_eq!(rows(&read, Table::Symbols, ["name"]), ["f"]);
    assert_eq!(rows(&read, Table::ParseErrors, ["line"]).len(), 0);

    let refused = rows(&nested(1_000_000), Table::ParseErrors, ["line", "message"]);
    assert_eq!(refused, ["1 nested too deeply to parse"]);
}
