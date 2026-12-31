//! Which method a call runs in Python, if the types that somebody wrote say it.

use super::{Project, Way};

const STORE: &str = r#"
from functools import cache

class Base:
    def close(self): pass

class Store(Base):
    repo: "Repo"

    def save(self): pass

    def fresh(self) -> "Store": return self

    @property
    def main(self) -> "Repo": return self.repo

    async def load(self) -> "Repo": return self.repo

    def own(self):
        self.repo.get()
        self.main.get()
        self.fresh().save()

class Repo:
    name: str

    def get(self): pass

class Fast(Store):
    def save(self): pass

def open_it() -> Store: return Store()

current = Store()

def many() -> list[Store]: return []

@cache
def made() -> Store: return Store()
"#;

/// A function of `use.py`, and the methods that its calls run. `-` for none: it isn't
/// certain, or nobody wrote it.
const KNOWN: &[(&str, &str)] = &[
    ("def f(s: Store): s.save()", "Store.save"),
    ("def f(s: 'Store'): s.close()", "Base.close"),
    ("def f(s: store.Store): s.save()", "Store.save"),
    ("def f(s: Store | None): s.save()", "Store.save"),
    ("def f(s: Optional[Store]): s.save()", "Store.save"),
    ("def f(s: Fast): s.save()", "Fast.save"),
    ("def f(s: Store): s.repo.get()", "Repo.get"),
    ("def f(s: Store): s.main.get()", "Repo.get"),
    ("def f(s: Store): s.fresh().fresh().save()", "Store.save Store.fresh Store.fresh"),
    ("def f(): open_it().save()", "Store.save open_it"),
    ("def f(): store.open_it().repo.get()", "Repo.get open_it"),
    ("def f(): Store().save()", "Store.save Store"),
    ("async def f(s: Store): (await s.load()).get()", "Repo.get Store.load"),
    ("def f(s: Store):\n    def inner(): s.save()", "Store.save"),
    // Nobody waits for it, so there is no `Repo` yet.
    ("def f(s: Store): s.load().get()", "- Store.load"),
    ("def f(s: Store): s.gone()", "-"),
    ("def f(s: Store): s.repo.name.get()", "-"),
    ("def f(s: Store | Fast): s.save()", "-"),
    ("def f(s: list[Store]): s.save()", "-"),
    ("def f(s: Store):\n    s = other(s)\n    s.save()", "- -"),
    ("def f(s: Store):\n    if isinstance(s, Fast): s.save()", "- -"),
    ("def f(s: Store): return lambda s: s.save()", "-"),
    ("def f[Store](s: Store): s.save()", "-"),
    ("def f(): many().save()", "- many"),
    // A variable of the function.
    ("def f():\n    s = Store()\n    s.save()", "Store Store.save"),
    ("def f():\n    s = open_it()\n    r = s.repo\n    r.get()", "open_it Repo.get"),
    ("def f(s: Store):\n    r = None\n    r = s.repo\n    r.get()", "Repo.get"),
    ("def f():\n    s: Store = make()\n    s = make()\n    s.save()", "- - Store.save"),
    ("async def f(s: Store):\n    r = await s.load()\n    r.get()", "Store.load Repo.get"),
    (
        "def f(a):\n    if a: s = Store()\n    else: s = Store()\n    s.save()",
        "Store Store Store.save",
    ),
    ("def f(a):\n    s = Store()\n    if a: s = Fast()\n    s.save()", "Store Fast -"),
    ("def f(a):\n    s = Store()\n    for s in a: s.save()", "Store -"),
    ("def f(a):\n    s, b = Store(), 1\n    s.save()", "Store -"),
    ("def f(s):\n    s = Store()\n    s.save()", "Store -"),
    ("def f():\n    s = Store()\n    if isinstance(s, Fast): s.save()", "Store - -"),
    ("def f():\n    s = Store()\n    return lambda s: s.save()", "Store -"),
    // An attribute that a method gives to the object.
    (
        "class A:\n    def __init__(self, s: Store): self.s = s\n    def f(self): self.s.save()",
        "Store.save",
    ),
    (
        "class A:\n    def __init__(self): self.s = Store()\n    def f(self): self.s.repo.get()",
        "Repo.get",
    ),
    (
        "class A:\n    def __init__(self): self.s: Store = make()\n    def f(self): self.s.save()",
        "Store.save",
    ),
    (
        "class A:\n    def __init__(self, s: Store): self.s = s\n    def g(self): self.s = None\n    def f(self): self.s.save()",
        "Store.save",
    ),
    (
        "class A:\n    def __init__(self, s: Store): self.s = s\n    def g(self): self.s = Fast()\n    def f(self): self.s.save()",
        "-",
    ),
    ("class A:\n    def __init__(self, s): self.s = s\n    def f(self): self.s.save()", "-"),
    (
        "class A:\n    def __init__(self, s: Store): self.s = s\n    def f(self):\n        if isinstance(self.s, Fast): self.s.save()",
        "- -",
    ),
    (
        "class A:\n    def __init__(self, Store): self.s = Store()\n    def f(self): self.s.save()",
        "-",
    ),
    // A variable of a module, or of the body of a class.
    ("S = Store()\ndef f(): S.save()", "Store.save"),
    ("S = Store()\ndef f(): S.repo.get()", "Repo.get"),
    ("def f(): store.current.save()", "Store.save"),
    ("S = None\ndef f():\n    global S\n    S = Store()\ndef g(): S.save()", "Store"),
    ("S = Store()\nS = Fast()\ndef f(): S.save()", "-"),
    ("S = Store()\ndef g():\n    global S\n    S = Fast()\ndef f(): S.save()", "-"),
    ("class A:\n    s = Store()\n    def f(self): self.s.save()", "Store.save"),
    ("class A:\n    s = None\n    def f(self): self.s.save()", "-"),
    // A decorator can make anything of a function.
    ("def f(): made().save()", "- made"),
];

const IMPORTS: &str = "from typing import Optional\nimport store\nfrom store import Store, Fast, open_it, many, made\n\n";

fn targets(project: &Project, function: &str) -> String {
    let path = "coalesce(s.parent_name || '.', '') || s.name";
    project.ask(&format!(
        "SELECT coalesce(group_concat(target, ' '), '') FROM (
           SELECT coalesce({path}, '-') AS target FROM calls c
           LEFT JOIN symbols s ON s.id = c.callee_symbol_id
           WHERE c.caller_name = '{function}' ORDER BY c.id)"
    ))
}

#[test]
fn a_method_is_found_by_the_types_that_are_written() {
    let project = Project::empty();
    project.write("store.py", STORE);
    for (number, (code, _)) in KNOWN.iter().enumerate() {
        let code = code.replacen("def f", &format!("def f{number}"), 1);
        let code = code.replace("def inner", &format!("def inner{number}"));
        project.write(&format!("use{number}.py"), &format!("{IMPORTS}{code}\n"));
    }
    project.run(Way::Update);
    let mut wrong = Vec::new();
    for (number, (code, expected)) in KNOWN.iter().enumerate() {
        let name = if code.contains("def inner") { "inner" } else { "f" };
        let found = targets(&project, &format!("{name}{number}"));
        if found != *expected {
            wrong.push(format!("{code}\n  expected {expected}, found {found}"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    assert_eq!(targets(&project, "own"), "Repo.get Repo.get Store.save Store.fresh");
}

/// The type that a call goes through changes in a file that the caller doesn't name.
#[test]
fn a_call_follows_the_types_that_are_written() {
    let project = Project::empty();
    let shop = |field: &str| {
        let import = "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from store import Repo, Fast\n";
        format!("{import}class Shop:\n    it: '{field}'\n")
    };
    let use_it = "from shop import Shop\ndef f(s: Shop): s.it.get()\n";
    let texts = [
        ("shop.py", shop("Repo"), "Repo.get"),
        ("shop.py", shop("Fast"), "-"),
        (
            "store.py",
            STORE.replace("    def close", "    def get(self): pass\n    def close"),
            "Base.get",
        ),
        ("shop.py", shop("Repo | Fast"), "-"),
        ("shop.py", shop("Repo"), "Repo.get"),
        ("store.py", STORE.replace("class Repo:", "class Other:"), "-"),
        ("store.py", STORE.to_owned(), "Repo.get"),
    ];
    project.write("store.py", STORE);
    project.write("use.py", use_it);
    for (path, text, expected) in texts {
        project.write(path, &text);
        project.run(Way::Update);
        project.assert_is_like_new(&text);
        assert_eq!(targets(&project, "f"), expected, "{text}");
    }
}

/// The type stands behind `from .shapes import *`, in a file that an update doesn't load
/// before somebody asks for it.
#[test]
fn a_type_behind_a_star_import_is_found_again() {
    let project = Project::empty();
    let user = "from service import Service\ndef f(s: Service): s.shape.draw()\n";
    let files = [
        ("img/__init__.py", "from .shapes import *\n"),
        ("img/shapes.py", "class Shape:\n    def draw(self): pass\n"),
        ("service.py", "import img\nclass Service:\n    shape: img.Shape\n"),
        ("use.py", user),
    ];
    for (path, text) in files {
        project.write(path, text);
    }
    project.run(Way::Update);
    assert_eq!(targets(&project, "f"), "Shape.draw");
    project.write("use.py", &format!("import os\n{user}"));
    project.run(Way::Update);
    project.assert_is_like_new("with one more import");
    assert_eq!(targets(&project, "f"), "Shape.draw");
}
