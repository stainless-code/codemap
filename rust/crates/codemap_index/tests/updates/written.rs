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
