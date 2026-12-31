//! What a small file becomes. Whole projects are in `scripts/known-answers/rust`.

use codemap_db::rows::{Read, Rows, Table};
use codemap_rust::{extract, outline};

/// The values of each row, with `-` for none.
fn rows<const N: usize>(source: &str, table: Table, columns: [&str; N]) -> Vec<String> {
    let mut rows = Rows::default();
    let place = rows.text("src/a.rs");
    extract(source, &mut rows, place, false);
    let shown = |value: Read| {
        let text = value.text().map(ToOwned::to_owned);
        text.or_else(|| value.number().map(|one| one.to_string())).unwrap_or_else(|| "-".to_owned())
    };
    rows.read(table, columns).map(|row| row.map(shown).join(" ")).collect()
}

/// The code in a function, and what its calls look like.
fn calls_in(body: &str) -> Vec<String> {
    rows(&format!("fn f() {{\n{body}\n}}\n"), Table::Calls, ["callee_name"])
}

const STORE: &str = r#"//! Keeps things.

/// Limits it.
pub const LIMIT: usize = 3;
const NAME: &str = "a b";
pub(crate) static OPEN: AtomicBool = AtomicBool::new(false);

/// Holds them.
///
/// For good.
#[derive(Debug, serde::Serialize)]
pub struct Store<K: Hash> {
    /// By key.
    pub items: HashMap<K, String>,
    #[serde(skip)]
    count: usize,
}

pub struct Pair(u8, Store<u8>);

pub(crate) enum Shape {
    Round(f64),
    Flat { side: f64 },
}

union Bits { whole: u32 }

pub trait Area: Shape2 + fmt::Debug {
    const SIDES: u32;
    type Unit;
    fn area(&self) -> f64;
    fn twice(&self) -> f64 {
        self.area() * 2.0
    }
}

pub type Items<K> = Vec<Store<K>>;

impl<K: Hash> Store<K> {
    /// Makes one.
    #[must_use]
    pub fn new() -> Self {
        fn helper(at: u8) -> u8 {
            at
        }
        Self { items: HashMap::new(), count: helper(1).into() }
    }

    pub async unsafe fn add<'a, V>(&'a mut self, key: K, (left, _): (V, u8)) -> Result<(), Full>
    where
        V: Into<String>,
    {
        Ok(())
    }
}

mod inner {
    pub fn deep() {}
}

macro_rules! twice {
    ($a:expr) => {
        $a + $a
    };
}
"#;

#[test]
fn declarations() {
    let columns = ["kind", "parent_name", "name", "line_start", "line_end", "is_exported"];
    let expected = [
        "const - LIMIT 4 4 1",
        "const - NAME 5 5 0",
        "static - OPEN 6 6 0",
        "struct - Store 11 17 1",
        "property Store items 14 14 1",
        "property Store count 15 16 0",
        "struct - Pair 19 19 1",
        "enum - Shape 21 24 0",
        "variant Shape Round 22 22 0",
        "variant Shape Flat 23 23 0",
        "union - Bits 26 26 0",
        "property Bits whole 26 26 0",
        "trait - Area 28 35 1",
        "const Area SIDES 29 29 1",
        "type Area Unit 30 30 1",
        "method Area area 31 31 1",
        "method Area twice 32 34 1",
        "type - Items 37 37 1",
        "method Store new 41 47 1",
        "function new helper 43 45 0",
        "method Store add 49 54 1",
        "module - inner 57 59 0",
        "function - deep 58 58 1",
        "macro - twice 61 65 0",
    ];
    assert_eq!(rows(STORE, Table::Symbols, columns), expected);
    let exports = rows(STORE, Table::Exports, ["name", "kind"]);
    let expected = [
        "LIMIT value",
        "OPEN internal",
        "Store type",
        "Pair type",
        "Shape internal",
        "Area type",
        "Items type",
    ];
    assert_eq!(exports, expected);
}

/// Linking finds the members of a type by the scope of its body.
#[test]
fn a_type_and_what_is_in_it_share_a_scope() {
    let source = "struct A { b: u8 }\nenum C { D }\ntrait E { fn f(); }\nimpl A { fn g() {} }\n";
    let found = rows(source, Table::Symbols, ["name", "scope_local_id", "class_scope_id"]);
    assert_eq!(found, ["A 0 1", "b 1 1", "C 0 2", "D 2 2", "E 0 3", "f 3 3", "g 5 5"]);
    let scopes = rows(source, Table::Scopes, ["local_id", "kind", "owner_symbol_name"]);
    let expected = [
        "0 module -",
        "1 class A",
        "2 class C",
        "3 interface E",
        "4 method f",
        "5 class A",
        "6 method g",
    ];
    assert_eq!(scopes, expected);
}

#[test]
fn signatures_are_as_they_are_written() {
    let expected = [
        "pub const LIMIT: usize",
        "const NAME: &str",
        "pub(crate) static OPEN: AtomicBool",
        "pub struct Store<K: Hash>",
        "pub items: HashMap<K, String>",
        "count: usize",
        "pub struct Pair(u8, Store<u8>)",
        "pub(crate) enum Shape",
        "Round(f64)",
        "Flat { side: f64 }",
        "union Bits",
        "whole: u32",
        "pub trait Area: Shape2 + fmt::Debug",
        "const SIDES: u32",
        "type Unit",
        "fn area(&self) -> f64",
        "fn twice(&self) -> f64",
        "pub type Items<K> = Vec<Store<K>>",
        "pub fn new() -> Self",
        "fn helper(at: u8) -> u8",
        "pub async unsafe fn add<'a, V>(&'a mut self, key: K, (left, _): (V, u8)) -> Result<(), Full> where V: Into<String>",
        "mod inner",
        "pub fn deep()",
        "macro_rules! twice",
    ];
    assert_eq!(rows(STORE, Table::Symbols, ["signature"]), expected);
    let values = rows(STORE, Table::Symbols, ["value"]);
    assert_eq!(values[..3], ["3", "\"a b\"", "-"]);
    let functions = ["name", "param_count", "return_type", "is_async"];
    let functions = rows(STORE, Table::Symbols, functions);
    assert_eq!(functions[18], "new 0 Self 0");
    assert_eq!(functions[20], "add 2 Result<(), Full> 1");
    let params = rows(STORE, Table::FunctionParams, ["owner_name", "name", "type_text"]);
    assert_eq!(params, ["helper at u8", "add key K", "add (left, _) (V, u8)"]);
}

#[test]
fn only_a_doc_comment_describes_what_stands_below() {
    let docs = rows(STORE, Table::Symbols, ["name", "doc_comment"]);
    let with_text: Vec<&str> =
        docs.iter().map(|doc| &**doc).filter(|doc| !doc.ends_with(" -")).collect();
    let expected =
        ["LIMIT Limits it.", "Store Holds them.\n\nFor good.", "items By key.", "new Makes one."];
    assert_eq!(with_text, expected);
    let source =
        "// a\nfn a() {}\n/** b\n * c */\nfn b() {}\n//// d\nfn d() {}\n/// e\n#[x]\nfn e() {}\n";
    let docs = rows(source, Table::Symbols, ["name", "doc_comment"]);
    assert_eq!(docs, ["a -", "b b\nc", "d -", "e e"]);
}

#[test]
fn numbers_of_functions() {
    for (body, complexity, cognitive) in [
        ("if a {} else if b {} else {}", 3, 3),
        ("loop { if a {} }", 3, 3),
        ("while a {}", 2, 1),
        ("for a in b { continue; }", 2, 1),
        ("match a { 1 | 2 => {} 3 => {} _ => {} }", 3, 1),
        ("match a { 1 => if b {}, _ => {} }", 3, 3),
        ("a && b && c || d;", 4, 2),
        ("if let Some(b) = a && b {}", 3, 2),
        ("let Some(b) = a else { return };", 1, 0),
        ("f(|| if a {});", 2, 2),
        ("a?;", 1, 0),
    ] {
        let source = format!("fn f() {{\n{body}\n}}\n");
        let found = rows(&source, Table::Symbols, ["complexity", "cognitive_complexity"]);
        assert_eq!(found, [format!("{complexity} {cognitive}")], "{body}");
    }
}

#[test]
fn each_name_of_a_use_has_a_row() {
    let source = r"
use std::{collections::HashMap, fmt::{self, Display as Show}, io::*};
use crate::store::Store;
pub use store::Kind as Sort;
pub(crate) use r#type::Name;
pub use inner::*;
use serde;
use Trait as _;
extern crate alloc as heap;
mod store;
#[macro_use]
#[path = 'linux.rs']
pub mod os;
mod inner {
    use super::Point;
    use super::super::up;
    mod deep;
}
"
    .replace('\'', "\"");
    let columns = ["source", "kind", "specifiers", "line_number"];
    let expected = [
        "std::collections::HashMap import [\"HashMap\"] 2",
        "std::fmt import [\"fmt\"] 2",
        "std::fmt::Display import [\"Display as Show\"] 2",
        "std::io::* import [\"*\"] 2",
        "crate::store::Store import [\"Store\"] 3",
        "store::Kind import [\"Kind as Sort\"] 4",
        "type::Name import [\"Name\"] 5",
        "inner::* import [\"*\"] 6",
        "serde import [\"serde\"] 7",
        "Trait import [\"Trait as _\"] 8",
        "alloc import [\"alloc as heap\"] 9",
        "mod store mod [] 10",
        "#[macro_use] #[path = \"linux.rs\"] mod os mod [] 13",
        "self::Point import [\"Point\"] 15",
        "super::up import [\"up\"] 16",
        "mod inner::deep mod [] 17",
    ];
    assert_eq!(rows(&source, Table::Imports, columns), expected);
    let names = ["imported_name", "local_name", "kind", "column_start"];
    let names = rows(&source, Table::ImportSpecifiers, names);
    assert_eq!(names[1..4], ["fmt fmt named 38", "Display Show named 55", "* * namespace 66"]);
    let columns = ["name", "kind", "re_export_source", "re_export_imported_name"];
    let exports = rows(&source, Table::Exports, columns);
    let expected =
        ["Sort value store::Kind Kind", "Name internal type::Name Name", "* value inner::* -"];
    assert_eq!(exports, expected);
}

/// `lines::locate()` uses another module without a `use`.
#[test]
fn a_path_names_a_module_too() {
    let sources = |body: &str| {
        let source = format!("fn f<T: Default>() {{\n{body}\n}}\n");
        rows(&source, Table::Imports, ["source"])
    };
    assert_eq!(sources("lines::locate(1); lines::locate(2);"), ["lines::locate"]);
    assert_eq!(sources("let a: crate::Store = super::a::b;"), ["crate::Store", "super::a::b"]);
    // These begin with a name that the file has already, or with none of a module.
    assert_eq!(sources("Store::new(); T::default(); u8::max(1, 2); Self::x();"), [""; 0]);
    let inner = "mod tests { fn f() { super::a::b(); self::c(); } }";
    assert_eq!(rows(inner, Table::Imports, ["source"]), ["self::a::b", "self::tests::c"]);
}

#[test]
fn names_of_the_module_are_noted_and_variables_are_not() {
    let source = r"
impl<K> Store<K> {
    fn put<T: Clone>(&mut self, given: crate::Item<T>, at: K) -> Vec<Self> {
        let local = given;
        self.last = local.get(KEY);
        other.first = helper(at);
        match local.kind {
            Kind::Round(size) if size > MAX => Point { x: size, at },
            MIN => |given| given + local,
            Point { x, .. } => x,
        };
    }
}
";
    let columns = ["name", "kind", "is_qualifier", "is_write", "line_start"];
    let expected = [
        "Store type 0 0 2",
        "Clone type 0 0 3",
        "crate type 1 0 3",
        "Item type 0 0 3",
        "Vec type 0 0 3",
        "last member 0 1 5",
        "get member 0 0 5",
        "KEY value 0 0 5",
        "other value 0 0 6",
        "first member 0 1 6",
        "helper value 0 0 6",
        "kind member 0 0 7",
        "Kind value 1 0 8",
        "Round value 0 0 8",
        "MAX value 0 0 8",
        "Point value 0 0 8",
        "x member 0 0 8",
        "at member 0 0 8",
        "MIN value 0 0 9",
        "Point value 0 0 10",
        "x member 0 0 10",
    ];
    assert_eq!(rows(source, Table::References, columns), expected);
}

#[test]
fn calls_have_the_names_of_the_code() {
    let columns = ["caller_scope", "callee_name", "args_count", "is_method_call"];
    let expected = [
        "<module> AtomicBool::new 1 0",
        "Area.twice self.area 0 1",
        "Store.new HashMap::new 0 0",
        "Store.new helper().into 0 1",
        "Store.new helper 1 0",
    ];
    assert_eq!(rows(STORE, Table::Calls, columns), expected);
    for (code, expected) in [
        ("a.b().c();", vec!["b().c", "a.b"]),
        ("self.a.b.c()", vec!["self.a.b.c"]),
        ("a[0].b()", vec!["*.b"]),
        ("a()?.b().await;", vec!["a().b", "a"]),
        ("crate::a::b::<T>(1)", vec!["crate::a::b"]),
        ("Vec::<T>::new()", vec!["Vec::new"]),
        ("<Store as Default>::default()", vec!["Store::default"]),
        ("<T>::default()", vec!["T::default"]),
        ("(self.read)(1)", vec!["self.read"]),
        ("Some(a()); Ok(1); Err(b())", vec!["a", "b"]),
        ("|| a()", vec!["a"]),
        ("r#type(); a.r#unsafe()", vec!["type", "a.unsafe"]),
        ("Shape::Round(1.0)", vec!["Shape::Round"]),
    ] {
        assert_eq!(calls_in(code), expected, "{code}");
    }
}

/// A variable can hold any function, so its name says nothing about the call.
#[test]
fn a_variable_hides_what_has_its_name() {
    let scope_of = |body: &str| {
        let source = format!("fn f(given: fn()) {{\n{body}\n}}\n");
        rows(&source, Table::Calls, ["callee_name", "scope_local_id"])
            .into_iter()
            .find_map(|row| row.strip_prefix("helper ").map(ToOwned::to_owned))
    };
    for hidden in [
        "let helper = given; helper()",
        "if let Some(helper) = given { helper() }",
        "while let Some(mut helper) = given { helper() }",
        "for (helper, _) in given { helper() }",
        "match given { A { helper, .. } => helper(), _ => {} }",
        "match given { A { x: helper @ 1 } => helper(), _ => {} }",
        "a(|helper| helper())",
        "let Some(helper) = given else { return }; helper()",
        "let helper = given; { helper() }",
    ] {
        assert_eq!(scope_of(hidden).as_deref(), Some("-"), "{hidden}");
    }
    for seen in [
        "helper()",
        // A variable is no part of a path.
        "let one = given; one::helper(one); helper()",
        // Its own value is read before the name is there.
        "let helper = helper();",
        "if let Some(helper) = given {} helper()",
        "{ let helper = given; } helper()",
        "a(|helper| 1); helper()",
        "let Some(helper) = given else { return helper() };",
    ] {
        assert_eq!(scope_of(seen).as_deref(), Some("1"), "{seen}");
    }
}

/// `Pin` has some methods of its own.
#[test]
fn the_class_of_self_is_known_where_it_is_the_object() {
    let source = "impl A {\n    fn a(&self) { self.b(); Self::c(); self.d.e(); }\n    fn b(self: Pin<&mut Self>) { self.get_mut(); self.b(); }\n    fn c() { a.b() }\n}\n";
    let found = rows(source, Table::Calls, ["callee_name", "this_class_scope_id"]);
    let expected = ["self.b 1", "Self::c 1", "self.d.e 1", "self.get_mut -", "self.b 1", "a.b -"];
    assert_eq!(found, expected);
}

/// Only the macro knows what becomes of it, but most take code.
#[test]
fn what_stands_in_a_macro_counts() {
    for (code, expected) in [
        ("assert_eq!(a(), b.c(), \"{}\", d());", vec!["assert_eq!", "a", "b.c", "d"]),
        ("vec![a(), b(1)];", vec!["vec!", "a", "b"]),
        ("vec![a(); 3];", vec!["vec!", "a"]),
        ("std::println!(\"{}\", a())", vec!["std::println!", "a"]),
        ("select! { x = a() => b(x), else => c() }", vec!["select!", "a", "b", "c"]),
        ("json!({\"a\": a(), \"b\": [b::c()]})", vec!["json!", "a", "b::c"]),
        ("matches!(a(), Some(x) if b(x))", vec!["matches!", "a", "b"]),
        ("try_it!(let x = a(); x.b())", vec!["try_it!", "a", "x.b"]),
        ("outer!(inner!(a()))", vec!["outer!", "inner!", "a"]),
        ("mine!(a.b(), => )", vec!["mine!", "*.b"]),
        ("let a = 1; is!(\"$x\", a(), b.c())", vec!["is!", "a", "b.c"]),
    ] {
        assert_eq!(calls_in(code), expected, "{code}");
    }
    let source = "cfg_rt! {\n    pub mod task;\n    pub use task::spawn;\n    /// Runs.\n    pub fn run() { go(); }\n}\n";
    let symbols = ["kind", "name", "line_start", "name_column_start", "is_exported"];
    assert_eq!(rows(source, Table::Symbols, symbols), ["function run 5 11 1"]);
    assert_eq!(
        rows(source, Table::Imports, ["source", "line_number"]),
        ["mod task 2", "task::spawn 3"]
    );
    assert_eq!(
        rows(source, Table::Calls, ["callee_name", "caller_scope"]),
        ["cfg_rt! <module>", "go run"]
    );
}

/// The macro around this one can be read, whatever stands in the one inside.
#[test]
fn a_macro_in_a_macro_hides_nothing_around_it() {
    let source = "cfg! {\n    macro_rules! put { ($a:expr) => { $a.go() } }\n    pub trait Read { fn read(&self); }\n}\n";
    assert_eq!(rows(source, Table::Symbols, ["name"]), ["put", "Read", "read"]);
}

/// Its names are uses. Its own, `$a`, and the words of its pattern are none.
#[test]
fn a_macro_of_the_project_uses_what_it_names() {
    let source =
        "macro_rules! put {\n    ($a:expr) => { $crate::store::load($a); helper($a).run() };\n}\n";
    let calls = rows(source, Table::Calls, ["caller_scope", "callee_name"]);
    assert_eq!(calls, ["put crate::store::load", "put helper", "put *.run"]);
    assert_eq!(rows(source, Table::Imports, ["source"]), ["crate::store::load"]);
}

#[test]
fn attributes_and_what_they_name() {
    let columns = ["name", "args_text", "line"];
    let source = r#"
#[derive(Debug, serde::Serialize)]
#[serde(rename = "id", with = "times::seconds", default = "start")]
pub struct A;
#[inline]
#[cfg_attr(docsrs, doc(cfg(all(unix))), derive(Clone))]
#[unsafe(no_mangle)]
#[arg(long(1), value_parser = number(2), example = json!(3))]
fn b() {}
"#;
    let expected = [
        "Debug - 2",
        "Serialize - 2",
        "serde rename = \"id\", with = \"times::seconds\", default = \"start\" 3",
        "inline - 5",
        "cfg_attr docsrs, doc(cfg(all(unix))), derive(Clone) 6",
        "doc cfg(all(unix)) 6",
        "Clone - 6",
        "no_mangle - 7",
        "arg long(1), value_parser = number(2), example = json!(3) 8",
    ];
    assert_eq!(rows(source, Table::Decorators, columns), expected);
    let names = rows(source, Table::References, ["name", "line_start"]);
    let expected = [
        "Debug 2",
        "serde 2",
        "Serialize 2",
        "serde 3",
        "times 3",
        "seconds 3",
        "start 3",
        "Clone 6",
        "arg 8",
        "long 8",
        "number 8",
        "json 8",
    ];
    assert_eq!(names, expected);
    assert_eq!(rows(source, Table::Calls, ["callee_name"]), ["number", "json!"]);
}

/// Another file on another system.
#[test]
fn a_module_can_have_several_files() {
    let source =
        "#[cfg_attr(unix, path = \"unix.rs\")]\n#[cfg_attr(windows, path = \"win.rs\")]\nmod os;\n";
    let expected = ["#[path = \"unix.rs\"] mod os", "#[path = \"win.rs\"] mod os", "mod os"];
    assert_eq!(rows(source, Table::Imports, ["source"]), expected);
}

#[test]
fn a_block_belongs_to_a_type_and_maybe_to_a_trait() {
    let columns = [
        "child_name",
        "child_kind",
        "child_line_start",
        "relation",
        "base_simple_name",
        "type_args",
    ];
    let source = "
impl fmt::Display for Store {}
pub struct Store;
impl From<Other> for Store {}
impl<'a> Read for &'a mut crate::Far {}
impl<T: Read> Source for T {}
impl Store {}
trait Area: Shape {}
impl<T> Into<T> for Store where T: Read {}
";
    let expected = [
        "Area trait 8 extends Shape -",
        "Store struct 2 implements Display -",
        "Store struct 4 implements From Other",
        "Far impl 5 implements Read -",
        "Store struct 9 implements Into T",
    ];
    assert_eq!(rows(source, Table::TypeHeritage, columns), expected);
}

#[test]
fn tests_are_what_cargo_runs() {
    let source = "
#[cfg(test)]
mod tests {
    #[test]
    fn first() {}
    #[tokio::test(flavor = \"x\")]
    #[ignore = \"slow\"]
    async fn second() {}
    #[cfg_attr(miri, ignore)]
    #[test]
    fn third() {}
    fn helper() {}
}
";
    let found =
        rows(source, Table::TestSuites, ["name", "line_start", "is_skipped", "is_conditional"]);
    assert_eq!(found, ["first 4 0 0", "second 6 1 0", "third 9 0 1"]);
}

#[test]
fn what_a_file_does_when_it_runs() {
    let source = "fn main() {\n    let home = std::env::var(\"HOME\");\n    println!(\"{}\", home);\n    todo!();\n    env!(\"USER\");\n    panic!(\"no\");\n}\n";
    let found = rows(source, Table::RuntimeMarkers, ["kind", "detail", "line_start"]);
    let expected = [
        "main - 1",
        "process-env HOME 2",
        "console println 3",
        "throw todo 4",
        "process-env USER 5",
        "throw panic 6",
    ];
    assert_eq!(found, expected);
}

/// The parser goes on after a mistake, and the rest of the file is as before.
#[test]
fn a_file_with_a_mistake_keeps_the_rest() {
    let source = "fn a() {}\nfn b( { let x = ; }\nfn c() { d(); }\n";
    assert_eq!(rows(source, Table::ParseErrors, ["line"])[0], "2");
    let names = rows(source, Table::Symbols, ["name"]);
    assert!(names.contains(&"a".to_owned()) && names.contains(&"c".to_owned()), "{names:?}");
    assert!(outline(source).is_none());
    let source = "fn a() {\n    format!(one \\\"{}\\\"\", b);\n}\n";
    assert_eq!(rows(source, Table::ParseErrors, ["line"]), ["2"]);
    assert_eq!(outline("struct A;\nimpl A { fn b() {} }").map(|all| all.len()), Some(2));
}

#[test]
fn a_note_counts_in_every_comment_and_only_there() {
    let source = "//! TODO: one\n\n/// a\n///\n/// NOTE: two\nfn a() {\n    /* FIXME(b): three */ \"TODO: no\";\n    c();\n}\n";
    let mut found = Rows::default();
    let place = found.text("src/a.rs");
    let notes = extract(source, &mut found, place, false).markers;
    let notes: Vec<_> = notes.iter().map(|one| (one.line_number, &*one.content)).collect();
    assert_eq!(notes, [(1, "one"), (5, "two"), (7, "b: three")]);
    let lines = ["total_lines", "code_lines", "blank_lines", "comment_lines"];
    assert_eq!(rows(source, Table::FileMetrics, lines), ["10 3 2 5"]);
}

/// Names and comments aside, it is the same function.
#[test]
fn two_functions_with_the_same_structure_have_the_same_hash() {
    let source = "fn a(x: u8) { /// one\n let y = x; b(y, 1) }\nfn c(z: u8) { let w = z; d(w, 2,) }\nfn e() { }";
    let hashes = rows(source, Table::Symbols, ["body_hash"]);
    assert_eq!(hashes[0], hashes[1]);
    assert_ne!(hashes[0], hashes[2]);
}

/// Linux, Windows: both are there, whatever computer runs codemap.
#[test]
fn a_function_for_each_system_has_a_row() {
    let source = "#[cfg(unix)]\nfn a() {}\n#[cfg(windows)]\nfn a() {}\n";
    assert_eq!(rows(source, Table::Symbols, ["name", "line_start"]), ["a 1", "a 3"]);
}

#[test]
fn deep_code_ends_in_an_error_and_not_in_a_crash() {
    for (open, close) in [("(", ")"), ("[", "]"), ("{", "}"), ("!", ""), ("a!(", ")"), ("|| ", "")]
    {
        let source =
            format!("fn f() {{ let x = {}1{}; }}\n", open.repeat(3000), close.repeat(3000));
        rows(&source, Table::Symbols, ["name"]);
    }
    let source = format!("fn f() {{ {} {{}} }}\n", "if a {} else ".repeat(5000));
    assert_eq!(rows(&source, Table::Symbols, ["complexity"]), ["5001"]);
    let source = format!("fn f() {{ a{}; }}\n", ".b()".repeat(5000));
    assert_eq!(rows(&source, Table::Calls, ["callee_name"]).len(), 5000);
}
