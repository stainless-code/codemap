//! What a small file becomes. Whole projects are in
//! `scripts/known-answers/python`.

use codemap_db::rows::{Read, Rows, Table};
use codemap_python::{extract, outline};

/// The values of each row, with `-` for none.
fn rows<const N: usize>(source: &str, table: Table, columns: [&str; N]) -> Vec<String> {
    let mut rows = Rows::default();
    extract(source, "app/a.py", &mut rows, false);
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

/// Nobody knows yet what is called, and where an import leads.
#[test]
fn calls_and_imports_stay_as_they_are_written() {
    let columns = ["caller_name", "callee_name", "line_start"];
    let calls = rows(STORE, Table::Calls, columns);
    assert_eq!(calls, ["fetch range 10", "fetch client.get 12", "save inner 24"]);
    let imports = rows(STORE, Table::Imports, ["source", "line_number"]);
    assert_eq!(imports, ["os 2", "..models 3", ".db 4"]);
    let names = rows(STORE, Table::ImportSpecifiers, ["imported_name", "local_name", "kind"]);
    assert_eq!(names, ["* os namespace", "User U named", "* * namespace"]);
    let bases = rows(STORE, Table::TypeHeritage, ["base_simple_name", "resolution_kind"]);
    assert_eq!(bases[0], "Base qualified-unresolved");
    assert_eq!(rows(STORE, Table::Exports, ["name"]).len(), 0);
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
