//! What the code itself says about a value.

mod reading;

use codemap_db::rows::Table;
use reading::rows;

fn types_of(source: &str) -> Vec<String> {
    let all = rows(source, Table::Symbols, ["name", "value_type"]);
    all.into_iter().filter(|row| !row.ends_with(" -")).collect()
}

/// The way to the object of each call of a method in a function.
fn ways_in(body: &str) -> Vec<String> {
    let source = format!(
        "use std::sync::{{Arc, Mutex}};\nuse tokio::sync::Mutex as Waiting;\nimpl<T: Matcher> Store<T> {{\nfn f<R: Read + Clone>(&self, repo: &Repo, list: Vec<Repo>, own: T, reader: R, maybe: Option<Arc<Repo>>) {{\n{body}\n}}\n}}\n"
    );
    let all = rows(&source, Table::Calls, ["callee_name", "is_method_call", "receiver_type"]);
    let methods = all.iter().filter_map(|row| row.split_once(" 1 "));
    methods.map(|(_, way)| way.to_owned()).collect()
}

#[test]
fn types_are_written_without_what_a_call_goes_through() {
    let source = "
use std::{collections::HashMap, cell::RefCell, sync::{Mutex, RwLock}};
use parking_lot::Mutex as Quick;
use crate::own::Rc;
struct A {
    plain: Repo,
    far: crate::store::Repo,
    behind: &'static mut Box<Arc<Repo>>,
    list: Vec<Option<Repo>>,
    part: [Repo; 3],
    map: HashMap<String, Repo>,
    pair: (Repo, u8),
    lock: Mutex<Repo>,
    lock_of_two: RwLock<Repo>,
    cell: RefCell<Repo>,
    own: Rc<Repo>,
    any: Box<dyn Matcher + Send>,
    call: Box<dyn Fn(u8) -> Repo>,
    many: Box<dyn Iterator<Item = Repo>>,
    two: Box<dyn Matcher + Reader>,
    gone: Self::Item,
}
struct Rows<K, V: Matcher> { key: K, value: Vec<V> }
impl<'a, X, Y> Deref for Rows<Y, X> { type Target = X; fn deref(&self) -> &X {} }
enum Kind { Small(Repo, u8), Wide { left: Repo }, Plain }
struct Pair(Repo);
type All = Vec<Repo>;
const LIMIT: Limit = Limit(1);
fn open() -> io::Result<Repo> {}
fn nothing() {}
fn any<T, U: Matcher, V>(x: T) -> T where V: Matcher {}
fn known<U: Matcher>() -> U {}
fn where_known<V>() -> Option<V> where V: Matcher {}
";
    let expected = [
        r#"plain "Repo""#,
        r#"far "crate::store::Repo""#,
        r#"behind "Repo""#,
        r#"list {"[]":{"?":"Repo"}}"#,
        r#"part {"[]":"Repo"}"#,
        r#"map {"{}":"String","[]":"Repo"}"#,
        r#"pair {"0":"Repo","1":"u8"}"#,
        r#"lock {"lock":{"()":{"?":"Repo"}}}"#,
        r#"lock_of_two {"read":{"()":{"?":"Repo"}},"write":{"()":{"?":"Repo"}}}"#,
        r#"cell {"borrow":{"()":"Repo"},"borrow_mut":{"()":"Repo"}}"#,
        r#"own {"of":"Rc","with":["Repo"]}"#,
        r#"any "Matcher""#,
        r#"call {"()":"Repo"}"#,
        r#"many {"[]":"Repo"}"#,
        r#"two {"one_of":["Matcher","Reader"]}"#,
        r#"Small {"0":"Repo","1":"u8"}"#,
        r#"Wide {"left":"Repo"}"#,
        r#"Pair {"0":"Repo"}"#,
        r#"key {"param":0}"#,
        r#"value {"[]":{"param":1,"bound":"Matcher"}}"#,
        r#"Target {"param":1}"#,
        r#"deref {"param":1}"#,
        r#"All {"[]":"Repo"}"#,
        r#"LIMIT "Limit""#,
        r#"open {"?":"Repo"}"#,
        r#"known "Matcher""#,
        r#"where_known {"?":"Matcher"}"#,
    ];
    let mut found = types_of(source);
    found.sort_by_key(|row| expected.iter().position(|one| one == row));
    assert_eq!(found, expected);
}

#[test]
fn a_call_says_the_way_to_its_object() {
    for (body, expected) in [
        ("self.save()", vec![r#""Self""#]),
        ("repo.save()", vec![r#""Repo""#]),
        ("own.find()", vec![r#""Matcher""#]),
        ("reader.read()", vec![r#""Read""#]),
        ("self.repo.save()", vec![r#"[{"type":"Self"},".repo"]"#]),
        ("(&self.repo).save()", vec![r#"[{"type":"Self"},".repo"]"#]),
        ("list[0].save()", vec![r#"[{"type":{"[]":"Repo"}},".[]"]"#]),
        ("for one in &list { one.save() }", vec![r#"[{"type":{"[]":"Repo"}},".each"]"#]),
        (
            "let Some(one) = maybe else { return }; one.save()",
            vec![r#"[{"type":{"?":"Repo"}},".?"]"#],
        ),
        (
            "match maybe { Some(one) => one.save(), None => {} }",
            vec![r#"[{"type":{"?":"Repo"}},".?"]"#],
        ),
        ("let one = open(1)?; one.save()", vec![r#"["open",[],".?"]"#]),
        ("let one = Repo::new(); one.save()", vec![r#"["Repo::new",[]]"#]),
        ("let one = Arc::new(Repo { x: 1 }); one.save()", vec![r#""Repo""#]),
        ("let one: Repo = x.into(); one.save()", vec![r#"["x"]"#, r#""Repo""#]),
        ("let (a, b) = (repo, 1); a.save()", vec![r#"[{"type":{"0":"Repo"}},".0"]"#]),
        ("if let Kind::Small(a, _) = x { a.save() }", vec![r#"["Kind::Small",".0"]"#]),
        (
            "let Point { left, right: r } = x; left.save(); r.save()",
            vec![r#"["Point",".left"]"#, r#"["Point",".right"]"#],
        ),
        ("\"a\".len()", vec![r#""str""#]),
        ("T::default().find()", vec!["-"]),
        // What an inner name means is known only there.
        ("{ let repo = 1; repo.save() }", vec!["-"]),
        (
            "maybe.map(|one| one.save())",
            vec![r#"{"?":"Repo"}"#, r#"[{"type":{"?":"Repo"}},".each"]"#],
        ),
        ("list.sum(|one| one.save())", vec![r#"{"[]":"Repo"}"#, "-"]),
    ] {
        assert_eq!(ways_in(body), expected, "{body}");
    }
}
