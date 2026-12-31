//! Small projects, and where the paths in them lead.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_crates::{Crates, Found, Outside};
use codemap_db::rows::{Rows, Table};
use codemap_db::{FileStore, create_tables};
use rusqlite::Connection;

struct Project {
    db: Connection,
    crates: Crates,
}

impl Project {
    fn new(files: &[(&str, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let db = Connection::open_in_memory().unwrap();
        create_tables(&db).unwrap();
        let mut manifests = Vec::new();
        let mut store = FileStore::new(&db).unwrap();
        for (path, text) in files {
            if path.ends_with("Cargo.toml") {
                let file = folder.path().join(path);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, text).unwrap();
                manifests.push((*path).to_owned());
                continue;
            }
            let mut rows = Rows::default();
            let place = rows.text(path);
            rows.table(Table::Files, [()], |row, ()| {
                row.add(&[&place, &"", &0_u32, &0_u32, &"rust", &0_u32, &0_u32, &false]);
            });
            codemap_rust::extract(text, &mut rows, place, false);
            store.add(&rows).unwrap();
        }
        drop(store);
        let crates = Crates::load(&db, folder.path(), &manifests).unwrap();
        Self { db, crates }
    }

    /// `src/lines.rs#locate`, `src/lines.rs#Store::new`, or `src/lines.rs` for a module.
    fn find(&self, file: &str, path: &str) -> String {
        self.find_in(file, 0, path)
    }

    fn find_in(&self, file: &str, scope: u32, path: &str) -> String {
        match self.crates.find(file, scope, path) {
            Ok(Found { items, module, rest }) => {
                let shown = |id| {
                    let sql = "SELECT file_path || '#' || name FROM symbols WHERE id = ?";
                    self.db.query_row::<String, _, _>(sql, [id], |row| row.get(0)).unwrap()
                };
                let mut all: Vec<String> = module.map(str::to_owned).into_iter().collect();
                all.extend(items.iter().map(|item| shown(item.id)));
                format!("{}{}", all.join(" "), "+".repeat(rest))
            }
            Err(Outside::StandardLibrary) => "std".to_owned(),
            Err(Outside::Package) => "package".to_owned(),
            Err(Outside::MissingIn(file)) => format!("? {file}"),
            Err(Outside::Unknown) => "-".to_owned(),
        }
    }
}

const MANIFEST: &str = "[package]\nname = \"x-y\"\nedition = \"2024\"\n";

fn project(files: &[(&str, &str)]) -> Project {
    Project::new(&[&[("Cargo.toml", MANIFEST)], files].concat())
}

#[test]
fn a_path_goes_through_modules() {
    let found = project(&[
        (
            "src/lib.rs",
            "mod lines;\npub mod store;\nmod inner { pub fn deep() {} pub mod more; }\n",
        ),
        ("src/lines.rs", "pub fn locate() {}\nfn own() { }\n"),
        ("src/store/mod.rs", "pub struct Store;\nmod file;\n"),
        ("src/store/file.rs", "use super::Store;\nfn f() {}\n"),
        ("src/inner/more.rs", "pub fn most() {}\n"),
    ]);
    for (file, path, expected) in [
        ("src/lib.rs", "lines::locate", "src/lines.rs#locate"),
        ("src/store/file.rs", "crate::lines::locate", "src/lines.rs#locate"),
        ("src/store/file.rs", "super::Store", "src/store/mod.rs#Store"),
        ("src/store/file.rs", "super::super::lines", "src/lines.rs"),
        ("src/store/file.rs", "Store", "src/store/mod.rs#Store"),
        ("src/store/file.rs", "Store::new", "src/store/mod.rs#Store+"),
        ("src/store/file.rs", "self::f", "src/store/file.rs#f"),
        ("src/lines.rs", "crate::inner::deep", "src/lib.rs#deep"),
        ("src/lines.rs", "crate::inner::more::most", "src/inner/more.rs#most"),
        ("src/lines.rs", "own", "src/lines.rs#own"),
        ("src/lines.rs", "crate::lines::gone", "? src/lines.rs"),
        ("src/lines.rs", "std::fs::read", "std"),
        ("src/lines.rs", "helper", "-"),
        ("src/lines.rs", "Store", "-"),
    ] {
        assert_eq!(found.find(file, path), expected, "{path} in {file}");
    }
}

#[test]
fn a_name_can_come_through_others() {
    let found = project(&[
        (
            "src/lib.rs",
            "mod a;\nmod b;\nmod c;\npub use a::save as store;\npub use b::*;\npub use c::status;\n",
        ),
        ("src/a.rs", "pub fn save() {}\npub(crate) use crate::store as again;\n"),
        ("src/b.rs", "pub use crate::c::Kind;\npub fn wide() {}\n"),
        (
            "src/c.rs",
            "pub enum Kind { Small }\npub mod status { }\npub fn status() {}\npub use self::Kind::Small;\npub use super::c::ring as ring;\n",
        ),
        (
            "src/main.rs",
            "use x_y::{store, Kind as K};\nfn main() {}\nmod tests { use super::*; }\n",
        ),
    ]);
    for (file, path, expected) in [
        ("src/main.rs", "store", "src/a.rs#save"),
        ("src/main.rs", "K::Small", "src/c.rs#Kind+"),
        ("src/main.rs", "x_y::wide", "src/b.rs#wide"),
        ("src/main.rs", "x_y::status", "src/c.rs src/c.rs#status"),
        ("src/a.rs", "again", "src/a.rs#save"),
        ("src/a.rs", "crate::Kind", "src/c.rs#Kind"),
        ("src/a.rs", "crate::c::Small", "src/c.rs#Kind+"),
        ("src/c.rs", "ring", "-"),
    ] {
        assert_eq!(found.find(file, path), expected, "{path} in {file}");
    }
    assert_eq!(found.find_in("src/main.rs", 2, "K"), "src/c.rs#Kind");
}

#[test]
fn a_use_in_a_function_counts_only_there() {
    let found = project(&[
        ("src/lib.rs", "mod a;\nfn f() {\n    use a::save;\n    fn g() {}\n}\nfn h() {}\n"),
        ("src/a.rs", "pub fn save() {}\n"),
    ]);
    assert_eq!(found.find_in("src/lib.rs", 1, "save"), "src/a.rs#save");
    assert_eq!(found.find_in("src/lib.rs", 2, "save"), "src/a.rs#save");
    assert_eq!(found.find_in("src/lib.rs", 3, "save"), "-");
}

#[test]
fn packages_of_the_project_have_names() {
    let found = Project::new(&[
        (
            "Cargo.toml",
            "[workspace]\nmembers = [\"a\"]\n[workspace.dependencies]\nb-c = { path = \"libs/b\" }\nold = { path = \"libs/d\", package = \"d\" }\nserde = \"1\"\n[patch.crates-io]\npatched = { path = \"libs/p\" }\n",
        ),
        (
            "a/Cargo.toml",
            "[package]\nname = \"a\"\n[dependencies]\nb-c.workspace = true\nold.workspace = true\nserde.workspace = true\npatched = \"1\"\n[target.'cfg(unix)'.dev-dependencies]\nnew-name = { path = \"../libs/b\", package = \"b-c\" }\n[[bin]]\nname = \"tool\"\npath = \"tool/run.rs\"\n",
        ),
        ("a/tool/run.rs", "mod beside;\nfn main() {}\n"),
        ("a/tool/beside.rs", "pub fn near() {}\n"),
        ("a/tests/it.rs", "mod common;\n"),
        ("a/tests/common/mod.rs", "pub fn help() {}\n"),
        (
            "libs/b/Cargo.toml",
            "[package]\nname = \"b-c\"\n[lib]\nname = \"other\"\npath = \"b.rs\"\n",
        ),
        ("libs/b/b.rs", "pub fn b() {}\n"),
        ("libs/d/Cargo.toml", "[package]\nname = \"d\"\n"),
        ("libs/d/src/lib.rs", "pub fn d() {}\n"),
        ("libs/p/Cargo.toml", "[package]\nname = \"patched\"\n"),
        ("libs/p/src/lib.rs", "pub fn p() {}\n"),
    ]);
    for (path, expected) in [
        ("other::b", "libs/b/b.rs#b"),
        ("new_name::b", "libs/b/b.rs#b"),
        ("old::d", "libs/d/src/lib.rs#d"),
        ("patched::p", "libs/p/src/lib.rs#p"),
        ("serde::Serialize", "package"),
        ("beside::near", "a/tool/beside.rs#near"),
        ("nobody::x", "-"),
    ] {
        assert_eq!(found.find("a/tool/run.rs", path), expected, "{path}");
    }
    assert_eq!(found.find("a/tests/it.rs", "common::help"), "a/tests/common/mod.rs#help");
}

/// `#[path]`, and a file whose `mod` line only a macro writes.
#[test]
fn a_module_can_stand_elsewhere() {
    let found = project(&[
        (
            "src/lib.rs",
            "#[path = \"sys/linux.rs\"]\nmod os;\nautomod::dir!(\"src/jobs\");\nmod jobs;\n",
        ),
        ("src/sys/linux.rs", "pub fn open() {}\nmod deep;\n"),
        ("src/sys/deep.rs", "pub fn down() {}\n"),
        ("src/jobs/mod.rs", "\n"),
        ("src/jobs/clean.rs", "pub fn clean() { crate::os::open() }\n"),
    ]);
    assert_eq!(found.find("src/lib.rs", "os::open"), "src/sys/linux.rs#open");
    assert_eq!(found.find("src/lib.rs", "os::deep::down"), "src/sys/deep.rs#down");
    assert_eq!(found.find("src/jobs/clean.rs", "crate::os::open"), "src/sys/linux.rs#open");
    assert_eq!(found.find("src/lib.rs", "jobs::clean::clean"), "src/jobs/clean.rs#clean");
}

#[test]
fn an_exported_macro_belongs_to_the_top_of_its_crate() {
    let found = project(&[
        ("src/lib.rs", "mod a;\nmod b;\n"),
        ("src/a.rs", "#[macro_export]\nmacro_rules! warn { () => {} }\n"),
        ("src/b.rs", ""),
    ]);
    assert_eq!(found.find("src/b.rs", "crate::warn"), "src/a.rs#warn");
}

/// Two modules that take everything from each other.
#[test]
fn a_circle_ends() {
    let found = project(&[
        ("src/lib.rs", "mod a;\nmod b;\n"),
        ("src/a.rs", "pub use crate::b::*;\npub fn here() {}\nmod a;\n"),
        ("src/b.rs", "pub use crate::a::*;\n#[path = \"b.rs\"]\nmod b;\n"),
    ]);
    assert_eq!(found.find("src/b.rs", "here"), "src/a.rs#here");
    assert_eq!(found.find("src/a.rs", "crate::b::gone"), "? src/b.rs");
}

/// What stands in the type, in its blocks and in its traits.
#[test]
fn a_type_has_members_in_many_places() {
    let found = project(&[
        ("src/lib.rs", "mod a;\nmod b;\nuse a::Store;\nimpl Store { pub fn far() {} }\n"),
        (
            "src/a.rs",
            "use crate::b::{Area, Other};\npub struct Store { size: u8 }\nimpl Store { pub fn new() {} fn twice() {} }\nimpl Area for Store { fn area() {} fn new() {} }\nimpl Clone for Store { fn clone() {} }\nenum Kind { Small }\nimpl Other for Kind {}\n",
        ),
        (
            "src/b.rs",
            "pub trait Shape { fn shape() {} }\npub trait Area: Shape { fn area(); fn twice() {} fn thrice() {} }\npub trait Other { fn other() {} }\n",
        ),
    ]);
    let id = |name: &str| -> i64 {
        let sql = "SELECT id FROM symbols WHERE name = ?";
        found.db.query_row(sql, [name], |row| row.get(0)).unwrap()
    };
    let members = |of_type: &str, name: &str| {
        let sql = "SELECT file_path || ':' || line_start FROM symbols WHERE id = ?";
        let place = |id| found.db.query_row::<String, _, _>(sql, [id], |row| row.get(0)).unwrap();
        let members = found.crates.members(id(of_type), name);
        members.iter().map(|one| place(one.id)).collect::<Vec<_>>().join(" ")
    };
    for (of_type, name, expected) in [
        ("Store", "size", "src/a.rs:2"),
        ("Store", "far", "src/lib.rs:4"),
        ("Store", "new", "src/a.rs:3"),
        ("Store", "twice", "src/a.rs:3"),
        ("Store", "area", "src/a.rs:4"),
        ("Store", "thrice", "src/b.rs:2"),
        ("Store", "shape", "src/b.rs:1"),
        ("Store", "clone", "src/a.rs:5"),
        ("Store", "other", ""),
        ("Kind", "Small", "src/a.rs:6"),
        ("Kind", "other", "src/b.rs:3"),
        ("Area", "area", "src/b.rs:2"),
        ("Area", "shape", "src/b.rs:1"),
    ] {
        assert_eq!(members(of_type, name), expected, "{of_type}::{name}");
    }
    assert_eq!(found.crates.type_of_body("src/lib.rs", 1), Some(id("Store")));
}

/// Everybody takes everything from `lib.rs`, but it declares nothing.
#[test]
fn an_import_leads_to_the_file_that_declares_the_name() {
    let found = project(&[
        (
            "src/lib.rs",
            "mod a;\npub mod schema;\npub use a::Store;\nmod tests { use super::*; use helper::x; mod helper { pub fn x() {} } }\n",
        ),
        ("src/a.rs", "pub struct Store;\n"),
        ("src/schema.rs", "table! { users { id } }\n"),
        ("src/main.rs", "use x_y::Store;\n"),
    ]);
    for (file, path, expected) in [
        ("src/main.rs", "x_y::Store", Ok("src/a.rs")),
        ("src/lib.rs", "a::Store", Ok("src/a.rs")),
        ("src/lib.rs", "mod a", Ok("src/a.rs")),
        ("src/lib.rs", "self::*", Ok("src/lib.rs")),
        ("src/lib.rs", "helper::x", Ok("src/lib.rs")),
        ("src/main.rs", "x_y::schema::users::id", Ok("src/schema.rs")),
        ("src/main.rs", "std::fs", Err(Outside::StandardLibrary)),
    ] {
        assert_eq!(found.crates.file_of(file, path), expected, "{path} in {file}");
    }
}
