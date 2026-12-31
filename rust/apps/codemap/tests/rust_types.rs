//! Where a call of a method leads in Rust, by what the code says itself about its object.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fmt::Write as _;
use std::fs;

use project::codemap;

const LIB: &str = "
mod other;
use std::{cell::RefCell, collections::HashMap, ops::Deref, sync::{Arc, Mutex}};
pub use other::{Ext, Far, Held};

pub struct Repo { pub next: Option<Box<Repo>>, pub far: Far }
impl Repo {
    pub fn new() -> Self { todo!() }
    pub fn open() -> Result<Self, u8> { todo!() }
    pub fn save(&self) {}
    pub fn me(&self) -> &Self { self }
    pub async fn later(&self) -> Arc<Repo> { todo!() }
}
impl From<u8> for Repo { fn from(_: u8) -> Self { todo!() } }
impl From<u16> for Repo { fn from(_: u16) -> Self { todo!() } }

pub struct Pair(Repo, Far);
pub enum Kind { Small(Repo), Wide { far: Far } }
#[derive(Clone, Default)]
pub struct Shop { repos: Vec<Repo>, by_name: HashMap<String, Repo>, lock: Mutex<Repo>, cell: RefCell<Far> }

pub trait Saves { fn save(&self); fn twice(&self) {} fn myself(&self) -> &Self { self } }
impl Saves for Far { fn save(&self) {} }

pub struct Guard<T> { inner: T }
impl<T> Deref for Guard<T> { type Target = T; fn deref(&self) -> &T { &self.inner } }
pub static REPO: Repo = todo();
fn todo<T>() -> T { todo!() }
";

const OTHER: &str = "
pub struct Far;
impl Far { pub fn go(&self) {} }
pub type Held<T> = Result<T, u8>;
pub trait Ext { fn extra(&self) -> u8; }
impl<T> Ext for T { fn extra(&self) -> u8 { 1 } }
";

/// The last call of a method in each body, and where it leads: the type and the line of
/// the method, `library`, or nothing.
const CASES: &[(&str, &str)] = &[
    ("fn f(repo: &Repo) { repo.save(); }", "Repo.save"),
    ("fn f(repo: Arc<Mutex<Repo>>) { repo.lock().unwrap().save(); }", "Repo.save"),
    ("fn f() { Repo::new().me().save(); }", "Repo.save"),
    ("fn f() -> Result<(), u8> { Repo::open()?.save(); }", "Repo.save"),
    ("fn f() { let repo = Repo::from(1); repo.save(); }", "Repo.save"),
    ("async fn f(repo: Repo) { repo.later().await.save(); }", "Repo.save"),
    ("fn f(repo: Repo) { repo.next.as_ref().unwrap().far.go(); }", "Far.go"),
    ("fn f(repo: Repo) { if let Some(next) = &repo.next { next.save(); } }", "Repo.save"),
    ("fn f(pair: Pair) { pair.1.go(); }", "Far.go"),
    ("fn f(Pair(_, far): Pair) { far.go(); }", "Far.go"),
    ("fn f(kind: Kind) { match kind { Kind::Small(one) => one.save(), _ => {} } }", "Repo.save"),
    ("fn f(kind: Kind) { if let Kind::Wide { far } = kind { far.go(); } }", "Far.go"),
    ("fn f(shop: Shop) { for one in &shop.repos { one.save(); } }", "Repo.save"),
    ("fn f(shop: Shop) { for (_, one) in &shop.by_name { one.save(); } }", "Repo.save"),
    ("fn f(shop: Shop) { shop.by_name.get(\"a\").unwrap().save(); }", "Repo.save"),
    ("fn f(shop: Shop) { shop.repos.iter().rev().for_each(|one| one.save()); }", "Repo.save"),
    (
        "fn f(shop: Shop) { for (_, one) in shop.repos.iter().enumerate() { one.save(); } }",
        "Repo.save",
    ),
    ("fn f(shop: Shop) { shop.cell.borrow().go(); }", "Far.go"),
    ("fn f(held: Held<Repo>) { held.unwrap().save(); }", "Repo.save"),
    ("fn f(guard: Guard<Repo>) { guard.save(); }", "Repo.save"),
    ("fn f(guard: Guard<Vec<Repo>>) { guard[0].save(); }", "Repo.save"),
    ("fn f() { REPO.save(); }", "Repo.save"),
    ("fn f(one: &dyn Saves) { one.save(); }", "Saves.save"),
    ("fn f<T: Saves + Clone>(one: T) { one.save(); }", "Saves.save"),
    ("fn f<T>(one: T) where T: Saves { one.save(); }", "Saves.save"),
    ("fn f(one: impl Saves) { one.myself().twice(); }", "Saves.twice"),
    ("fn f(far: Far) { far.save(); }", "Far.save"),
    // The trait has it for all, and `Far` hasn't its own.
    ("fn f(far: Far) { far.twice(); }", "Saves.twice"),
    ("fn f(repo: Repo) { repo.extra(); }", "T.extra"),
    ("fn f(shop: Shop) { shop.clone().repos.first().unwrap().save(); }", "Repo.save"),
    ("fn f() { Shop::default().repos.pop().unwrap().save(); }", "Repo.save"),
    // Nobody in the project has them.
    ("fn f(shop: Shop) { shop.clone(); }", "library"),
    ("fn f(shop: Shop) { shop.repos.len(); }", "library"),
    ("fn f(text: String) { text.save(); }", ""),
    ("fn f() { Vec::<u8>::new().len(); }", "library"),
    // Not sure: what a macro gives, a type parameter that can be anything, and a value that
    // comes out of a function from elsewhere.
    ("fn f<T>(one: T) { one.save(); }", ""),
    ("fn f(repo: &mut Repo) { std::mem::take(repo).save(); }", ""),
    ("fn f(repo: Repo) { let one = ready!(repo); one.save(); }", ""),
    ("fn f(repo: Repo) { let repo = todo(); repo.save(); }", ""),
];

#[test]
fn a_call_of_a_method_follows_the_types() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let write = |path: &str, text: &str| {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    };
    write(".codemap/config.json", r#"{"rust":true}"#);
    write("Cargo.toml", "[package]\nname = \"x\"\n");
    write("src/other.rs", OTHER);
    let mut lib = LIB.to_owned();
    for (at, (code, _)) in CASES.iter().enumerate() {
        write(&format!("src/case{at}.rs"), &format!("use crate::*;\n{code}\n"));
        writeln!(lib, "mod case{at};").unwrap();
    }
    write("src/lib.rs", &lib);
    let sql = "SELECT c.file_path, coalesce(s.parent_name || '.' || s.name, c.callee_resolution_kind, '') AS target
        FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
        WHERE c.is_method_call = 1 AND c.id = (
          SELECT id FROM calls l WHERE l.file_path = c.file_path AND l.is_method_call = 1
          ORDER BY l.line_start DESC, l.column_start DESC LIMIT 1)";
    let answer = codemap(root, &["query", "--json", sql]);
    let rows: Vec<serde_json::Value> = serde_json::from_str(&answer.out).unwrap();
    let mut wrong = Vec::new();
    for (at, (code, expected)) in CASES.iter().enumerate() {
        let file = format!("src/case{at}.rs");
        let row = rows.iter().find(|row| row["file_path"] == file.as_str());
        let target = row.and_then(|row| row["target"].as_str());
        if target != Some(expected) {
            wrong.push(format!("{code}\n  {target:?}, not {expected:?}"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
