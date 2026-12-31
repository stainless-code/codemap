//! A name of Rust can lead through other files, and an `impl` can stand in any of them.
//! So an edit in one file decides what a call in another one means.

use super::{Project, WAYS, Way, each_at_once, open};

const SETTINGS: &str = r#"{"rust":true,"clones":{"enabled":false}}"#;
const MANIFEST: &str = "[package]\nname = \"shop\"\nedition = \"2024\"\n";
const STORE: &str = "pub struct Store;\n";
const SAVES: &str = "impl crate::store::Store {\n    pub fn save() {}\n}\n";

const SAVES_HERE: &str = "pub struct Store;\n\nimpl Store {\n    pub fn zsave(&self) {}\n}\n";

/// The files beside `src/main.rs`, and the texts of the one that changes. The calls in
/// `main` lead elsewhere after each change.
struct Case {
    name: &'static str,
    files: &'static [(&'static str, &'static str)],
    main: &'static str,
    path: &'static str,
    texts: [&'static str; 2],
}

const CASES: &[Case] = &[
    Case {
        name: "a function in a new file",
        files: &[],
        main: "mod store;\n\nfn main() {\n    store::save();\n}\n",
        path: "src/store.rs",
        texts: ["", "pub fn save() {}\n"],
    },
    Case {
        name: "an impl in another file",
        files: &[("src/store.rs", STORE), ("src/more.rs", "")],
        main: "mod store;\nmod more;\n\nfn main() {\n    store::Store::save();\n}\n",
        path: "src/more.rs",
        texts: ["// Nothing\n", SAVES],
    },
    Case {
        name: "a file that belongs to no module any more",
        files: &[("src/store.rs", STORE), ("src/inner/more.rs", SAVES)],
        main: "mod store;\nmod inner;\n\nfn main() {\n    inner::more::go();\n}\n",
        path: "src/inner/mod.rs",
        texts: ["pub mod more {\n    pub fn go() {}\n}\n", "pub mod more;\n"],
    },
    Case {
        name: "a name that is passed on from elsewhere",
        files: &[("src/a.rs", "pub fn save() {}\n"), ("src/b.rs", "pub fn save() {}\n")],
        main: "mod a;\nmod b;\nmod front;\n\nuse front::keep;\n\nfn main() {\n    keep();\n}\n",
        path: "src/front.rs",
        texts: ["pub use crate::a::save as keep;\n", "pub use crate::b::save as keep;\n"],
    },
    Case {
        name: "all names of another module",
        files: &[("src/a.rs", "pub fn save() {}\n"), ("src/b.rs", "pub fn save() {}\n")],
        main: "mod a;\nmod b;\nmod front;\n\nuse front::*;\n\nfn main() {\n    save();\n}\n",
        path: "src/front.rs",
        texts: ["pub use crate::a::*;\n", "pub use crate::b::*;\n"],
    },
    Case {
        name: "a method that a trait writes for all",
        files: &[("src/store.rs", STORE), ("src/more.rs", "")],
        main: "mod store;\nmod more;\n\nfn main() {\n    store::Store::save();\n}\n",
        path: "src/more.rs",
        texts: [
            "pub trait Saves {\n    fn save() {}\n}\n",
            "pub trait Saves {\n    fn save() {}\n}\n\nimpl Saves for crate::store::Store {}\n",
        ],
    },
    Case {
        name: "a macro that counts in the whole crate",
        files: &[("src/inner/macros.rs", "macro_rules! save {\n    () => {};\n}\n")],
        main: "#[macro_use]\nmod inner;\n\nfn main() {\n    save!();\n}\n",
        path: "src/inner/mod.rs",
        texts: ["mod macros;\n", "#[macro_use]\nmod macros;\n"],
    },
    Case {
        name: "a field with another type",
        files: &[("src/a.rs", SAVES_HERE), ("src/b.rs", SAVES_HERE)],
        main: "mod a;\nmod b;\nmod shop;\n\nfn main() {\n    shop::open().store.zsave();\n}\n",
        path: "src/shop.rs",
        texts: [
            "pub struct Shop {\n    pub store: crate::a::Store,\n}\npub fn open() -> Shop {}\n",
            "pub struct Shop {\n    pub store: crate::b::Store,\n}\npub fn open() -> Shop {}\n",
        ],
    },
    Case {
        name: "a type that a function gives, by a name that is passed on",
        files: &[
            ("src/a.rs", SAVES_HERE),
            ("src/b.rs", SAVES_HERE),
            ("src/shop.rs", "use crate::front::Store;\n\npub fn open() -> Option<Store> {}\n"),
        ],
        main: "mod a;\nmod b;\nmod front;\nmod shop;\n\nfn main() {\n    if let Some(one) = shop::open() {\n        one.zsave();\n    }\n}\n",
        path: "src/front.rs",
        texts: ["pub use crate::a::Store;\n", "pub use crate::b::Store;\n"],
    },
    Case {
        name: "a method in a new file, for a type that nobody names",
        files: &[
            ("src/store.rs", STORE),
            ("src/shop.rs", "pub fn open() -> Vec<crate::store::Store> {}\n"),
        ],
        main: "mod more;\nmod store;\nmod shop;\n\nfn main() {\n    for one in shop::open() {\n        one.zsave();\n    }\n}\n",
        path: "src/more.rs",
        texts: ["", "impl crate::store::Store {\n    pub fn zsave(&self) {}\n}\n"],
    },
    Case {
        name: "a trait that somebody brings for its method",
        files: &[
            ("src/a.rs", "pub trait Ext {\n    fn zsave(&self) {}\n}\nimpl<T> Ext for T {}\n"),
            ("src/store.rs", STORE),
        ],
        main: "mod a;\nmod front;\nmod store;\nuse front::*;\n\nfn go(one: store::Store) {\n    one.zsave();\n}\n",
        path: "src/front.rs",
        texts: ["// Nothing\n", "pub use crate::a::Ext;\n"],
    },
    Case {
        name: "what an alias stands for",
        files: &[("src/a.rs", SAVES_HERE), ("src/b.rs", SAVES_HERE)],
        main: "mod a;\nmod b;\nmod names;\nuse names::Held;\n\nfn go(one: Held<a::Store, b::Store>) {\n    one?.zsave();\n}\n",
        path: "src/names.rs",
        texts: ["pub type Held<T, U> = Result<T, U>;\n", "pub type Held<T, U> = Result<U, T>;\n"],
    },
    Case {
        name: "a package with another name",
        files: &[
            ("a/Cargo.toml", "[package]\nname = \"a\"\nedition = \"2024\"\n"),
            ("a/src/lib.rs", "pub fn save() {}\n"),
            ("b/Cargo.toml", "[package]\nname = \"b\"\nedition = \"2024\"\n"),
            ("b/src/lib.rs", "pub fn save() {}\n"),
        ],
        main: "fn main() {\n    kept::save();\n}\n",
        path: "Cargo.toml",
        texts: [
            "[package]\nname = \"shop\"\nedition = \"2024\"\n\n[dependencies]\nkept = { path = \"a\", package = \"a\" }\n",
            "[package]\nname = \"shop\"\nedition = \"2024\"\n\n[dependencies]\nkept = { path = \"b\", package = \"b\" }\n",
        ],
    },
];

/// Where the last call in `main` leads.
const TARGET: &str = "SELECT coalesce((SELECT s.file_path || ' ' || s.name
    FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id
    WHERE c.file_path = 'src/main.rs' ORDER BY c.callee_name LIKE '%.zsave' DESC, c.id DESC LIMIT 1), '')";

#[test]
fn a_call_follows_what_changes_on_its_way() {
    let ways = CASES.iter().flat_map(|case| WAYS.map(|way| (case, way)));
    each_at_once(ways, |(case, way)| {
        let project = Project::with_settings(SETTINGS);
        let fixed = [("Cargo.toml", MANIFEST), ("src/main.rs", case.main)];
        for (path, text) in fixed.into_iter().chain(case.files.iter().copied()) {
            project.write(path, text);
        }
        let [before, after] = case.texts;
        let mut targets = Vec::new();
        for text in [before, after, before] {
            if text.is_empty() {
                project.remove(case.path);
            } else {
                project.write(case.path, text);
            }
            match way {
                Way::Update => project.run(Way::Update),
                Way::Files => project.update(&[case.path]),
            }
            if targets.is_empty() {
                project.run(Way::Update);
            }
            project.assert_is_like_new(case.name);
            targets.push(open(&project.new).query_row(TARGET, [], |row| row.get(0)).unwrap());
        }
        let [first, second, third]: [String; 3] = targets.try_into().unwrap();
        assert_ne!(first, second, "{}", case.name);
        assert_eq!(first, third, "{}", case.name);
    });
}
