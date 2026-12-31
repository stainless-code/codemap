//! What the names of Rust mean, and which function a call runs. `codemap_crates` holds
//! all modules of a project, so this only asks it, name by name.
//!
//! Without a known type for what stands in front of a dot, a method is never linked by
//! its name. The call then stays open, and the answers call it possible.

mod changed;
mod edges;
mod values;

use std::cell::RefCell;
use std::collections::BTreeSet;

pub use changed::RustBefore;
use codemap_crates::{Crates, Declared, Found, Outside};
use rusqlite::{Connection, Row};
use rustc_hash::FxHashSet;
use values::{Called, Values};

use crate::sql::{Chosen, Columns};

const REFERENCES: &str = r#"
    SELECT id, name, scope_local_id, kind, is_qualifier, resolved_symbol_id, resolution_kind,
           is_external, line_start, column_start
    FROM "references" LEFT JOIN bindings ON reference_id = id
    WHERE kind <> 'member' AND file_path = ? ORDER BY id"#;

const DERIVED: &str =
    "SELECT line, column_start FROM decorators WHERE file_path = ? AND args_text IS NULL";

const CALLED_MACROS: &str =
    "SELECT line_start, column_start FROM calls WHERE file_path = ? AND callee_name GLOB '*!'";

const BIND: &str = "
    INSERT OR REPLACE INTO bindings (reference_id, resolved_symbol_id, resolution_kind, is_external)
    VALUES (?, ?, ?, ?)";

const CALLS: &str = "
    SELECT id, callee_name, is_method_call, this_class_scope_id, scope_local_id,
           callee_symbol_id, callee_resolution_kind, receiver_symbol_id, receiver_type
    FROM calls WHERE file_path = ? ORDER BY id";

const LINK: &str = "
    UPDATE main.calls
    SET callee_symbol_id = ?, callee_resolution_kind = ?, receiver_symbol_id = ? WHERE id = ?";

const HERITAGE: &str = "
    SELECT id, child_scope_local_id, coalesce(base_qualified_name, base_simple_name),
           base_file_path, base_symbol_id, resolution_kind
    FROM type_heritage WHERE child_file_path = ? ORDER BY id";

const BASE: &str = "
    UPDATE type_heritage SET base_file_path = ?, base_symbol_id = ?, resolution_kind = ?
    WHERE id = ?";

/// Whether `codemap_names` follows the names of a file here, and not with the others.
pub(crate) fn is_rust(path: &str) -> bool {
    codemap_crates::is_rust(path)
}

/// Links the names, the bases and the calls of all files of Rust, or of these. Writes
/// only what differs. True if a file needs other ones than before.
pub fn link_rust(
    db: &Connection,
    crates: &Crates,
    files: Option<&[String]>,
) -> rusqlite::Result<bool> {
    let chosen = files.map_or(Chosen::ALL, |files| Chosen::only(files.iter().map(String::as_str)));
    let sql = format!(
        "SELECT path FROM files WHERE language = 'rust' AND {} ORDER BY path",
        chosen.condition("path")
    );
    db.execute(
        &format!(
            "DELETE FROM call_sources WHERE file_path GLOB '*.rs'
             AND ({} OR file_path NOT IN (SELECT path FROM files))",
            chosen.condition("file_path")
        ),
        chosen.params(),
    )?;
    let values = Values::load(db, crates)?;
    let mut files = db.prepare(&sql)?;
    let mut files = files.query(chosen.params())?;
    let mut has_changed = false;
    while let Some(row) = files.next()? {
        let file = File {
            db,
            crates,
            values: &values,
            path: row.text(0)?,
            needs: RefCell::default(),
            asked: RefCell::default(),
        };
        file.bind()?;
        file.find_bases()?;
        file.follow_calls()?;
        edges::write_asked(db, file.path, file.asked.into_inner())?;
        has_changed |= edges::write_named(db, crates, file.path, file.needs.into_inner())?;
    }
    edges::write_of_blocks(db, crates)?;
    Ok(has_changed)
}

struct File<'a> {
    db: &'a Connection,
    crates: &'a Crates,
    values: &'a Values<'a>,
    path: &'a str,
    /// The files of all that its names mean.
    needs: RefCell<BTreeSet<String>>,
    /// The files that say what the objects of its calls are.
    asked: RefCell<BTreeSet<String>>,
}

/// Where a name stands, which decides which one of several it is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    Value,
    Type,
    /// In front of `::`.
    Qualifier,
    Derive,
    Macro,
}

/// What a name or a call means.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Meaning {
    symbol: Option<i64>,
    /// None: nobody knows.
    kind: Option<&'static str>,
    is_external: bool,
}

impl Meaning {
    const fn of(kind: &'static str) -> Self {
        Self { symbol: None, kind: Some(kind), is_external: false }
    }
}

impl File<'_> {
    fn declared(&self, Declared { file, id, .. }: Declared) -> Meaning {
        self.symbol(file, id)
    }

    fn need(&self, file: &str) {
        let mut needs = self.needs.borrow_mut();
        if file != self.path && !needs.contains(file) {
            needs.insert(file.to_owned());
        }
    }

    fn symbol(&self, file: &str, id: i64) -> Meaning {
        let kind = if file == self.path { "same-file" } else { "imported" };
        self.need(file);
        Meaning { symbol: Some(id), ..Meaning::of(kind) }
    }

    /// The only member of a type with this name.
    fn member(&self, of_type: i64, name: &str) -> Option<Meaning> {
        let found = self.crates.members(of_type, name);
        let [one] = found[..] else { return None };
        Some(self.symbol(one.file, one.id))
    }

    /// `new` of `Store::new`, and `Small` of `Kind::Small`.
    fn behind(&self, found: &Found) -> Option<Meaning> {
        let [name] = found.rest[..] else { return None };
        self.member(found.owner()?.id, name)
    }

    fn bind(&self) -> rusqlite::Result<()> {
        let mut rows = self.db.prepare_cached(REFERENCES)?;
        let mut write = self.db.prepare_cached(BIND)?;
        let places = |sql: &str| -> rusqlite::Result<FxHashSet<(u32, u32)>> {
            let mut rows = self.db.prepare_cached(sql)?;
            rows.query_map([self.path], |row| Ok((row.get(0)?, row.get(1)?)))?.collect()
        };
        let (derived, macros) = (places(DERIVED)?, places(CALLED_MACROS)?);
        let mut rows = rows.query([self.path])?;
        // The names of one path follow each other.
        let mut path = String::new();
        while let Some(row) = rows.next()? {
            let (name, is_qualifier): (&str, bool) = (row.text(1)?, row.get(4)?);
            path.push_str(name);
            let place = (row.get(8)?, row.get(9)?);
            let place = if derived.contains(&place) {
                Place::Derive
            } else if macros.contains(&place) {
                Place::Macro
            } else if is_qualifier {
                Place::Qualifier
            } else if row.text(3)? == "type" {
                Place::Type
            } else {
                Place::Value
            };
            let meaning = self.name(&path, row.get(2)?, place);
            let kind = meaning.kind.unwrap_or("unresolved");
            let is_known = row.get::<_, Option<i64>>(5)? == meaning.symbol
                && row.optional_text(6)? == Some(kind)
                && row.get::<_, Option<bool>>(7)? == Some(meaning.is_external);
            if !is_known {
                write.execute((
                    row.get::<_, i64>(0)?,
                    meaning.symbol,
                    kind,
                    meaning.is_external,
                ))?;
            }
            if is_qualifier {
                path.push_str("::");
            } else {
                path.clear();
            }
        }
        Ok(())
    }

    fn name(&self, path: &str, scope: u32, place: Place) -> Meaning {
        if place == Place::Macro
            && let own @ Meaning { symbol: Some(_), .. } = self.called_macro(path, scope)
        {
            return own;
        }
        let found = match self.crates.find(self.path, scope, path) {
            Ok(found) => found,
            Err(Outside::StandardLibrary | Outside::Package) => {
                return Meaning { is_external: true, ..Meaning::of("imported") };
            }
            // A macro wrote it there.
            Err(Outside::MissingIn(file)) => {
                self.need(file);
                return Meaning::of("imported");
            }
            Err(Outside::Unknown)
                if PRELUDE.contains(&path) || place == Place::Macro && MACROS.contains(&path) =>
            {
                return Meaning { is_external: true, ..Meaning::of("global") };
            }
            Err(Outside::Unknown) => return Meaning::of("unresolved"),
        };
        if place == Place::Qualifier && found.module.is_some() {
            return Meaning::of("imported");
        }
        let own = match place {
            Place::Type | Place::Qualifier => found.type_itself(),
            // A derive is a macro. A struct with its name is something else.
            Place::Derive => found.trait_itself().or_else(|| found.macro_itself()),
            Place::Macro => found.macro_itself(),
            Place::Value => {
                found.value().or_else(|| found.macro_itself()).or_else(|| found.type_itself())
            }
        };
        if let Some(own) = own {
            return self.declared(own);
        }
        self.behind(&found).unwrap_or_else(|| Meaning::of("imported"))
    }

    fn find_bases(&self) -> rusqlite::Result<()> {
        let mut rows = self.db.prepare_cached(HERITAGE)?;
        let mut write = self.db.prepare_cached(BASE)?;
        let mut rows = rows.query([self.path])?;
        while let Some(row) = rows.next()? {
            let written = row.text(2)?;
            let found = self.crates.find(self.path, row.get(1)?, written);
            let base = found.ok().and_then(|found| found.trait_itself());
            let kind = match base {
                Some(base) => self.declared(base).kind.unwrap_or_default(),
                None if written.contains("::") => "qualified-unresolved",
                None => "unresolved",
            };
            let (file, id) = (base.map(|base| base.file), base.map(|base| base.id));
            let is_known = row.optional_text(3)? == file
                && row.get::<_, Option<i64>>(4)? == id
                && row.text(5)? == kind;
            if !is_known {
                write.execute((file, id, kind, row.get::<_, i64>(0)?))?;
            }
        }
        Ok(())
    }

    fn follow_calls(&self) -> rusqlite::Result<()> {
        let mut rows = self.db.prepare_cached(CALLS)?;
        let mut write = self.db.prepare_cached(LINK)?;
        let mut rows = rows.query([self.path])?;
        while let Some(row) = rows.next()? {
            let (Meaning { symbol, kind, .. }, object) =
                if row.get(2)? { self.called_on_object(row)? } else { (self.called(row)?, None) };
            let is_known = row.get::<_, Option<i64>>(5)? == symbol
                && row.optional_text(6)? == kind
                && row.get::<_, Option<i64>>(7)? == object;
            if !is_known {
                write.execute((symbol, kind, object, row.get::<_, i64>(0)?))?;
            }
        }
        Ok(())
    }

    /// The method behind `store.save()`, and the type of `store`.
    fn called_on_object(&self, row: &Row) -> rusqlite::Result<(Meaning, Option<i64>)> {
        let Some((_, name)) = row.text(1)?.rsplit_once('.') else { return Ok(Default::default()) };
        let place = (self.path, row.get::<_, Option<u32>>(4)?.unwrap_or_default());
        let Some(way) = row.optional_text(8)? else { return Ok(Default::default()) };
        let Called { object, method, is_outside } =
            self.values.method(place, way, name, &self.asked);
        let meaning =
            match method.and_then(|method| Some((self.crates.place_of(method)?.0, method))) {
                Some((file, method)) => self.symbol(file, method),
                None if is_outside => Meaning::of("library"),
                None => Meaning::default(),
            };
        Ok((meaning, object))
    }

    fn called(&self, row: &Row) -> rusqlite::Result<Meaning> {
        let callee = row.text(1)?;
        let Some(scope) = row.get::<_, Option<u32>>(4)? else { return Ok(Meaning::default()) };
        if let Some(name) = callee.strip_suffix('!') {
            return Ok(self.called_macro(name, scope));
        }
        Ok(match self.crates.find(self.path, scope, callee) {
            Ok(found) => self.called_in(&found),
            Err(other) => called_outside(other, callee),
        })
    }

    fn called_in(&self, found: &Found) -> Meaning {
        if let Some(own) = found.value() {
            return self.declared(own);
        }
        // A type can have more than codemap sees: from a derive, or from a trait of
        // another package.
        self.behind(found).unwrap_or_default()
    }

    fn called_macro(&self, name: &str, scope: u32) -> Meaning {
        let last = name.rsplit("::").next().unwrap_or(name);
        let found = self.crates.find(self.path, scope, name);
        let own = found.as_ref().ok().and_then(Found::macro_itself);
        let own = own.or_else(|| self.crates.macro_named(self.path, last));
        match (own, found) {
            (Some(own), _) => self.declared(own),
            (None, Err(other)) => called_outside(other, name),
            (None, Ok(_)) => Meaning::default(),
        }
    }
}

fn called_outside(other: Outside, callee: &str) -> Meaning {
    match other {
        Outside::StandardLibrary | Outside::Package => Meaning::of("library"),
        Outside::Unknown => {
            let first = callee.split("::").next().unwrap_or(callee);
            let is_known = PRELUDE.contains(&first) || MACROS.contains(&callee);
            Meaning::of(if is_known { "library" } else { "unresolved" })
        }
        Outside::MissingIn(_) => Meaning::of("unresolved"),
    }
}

/// Names that every file of Rust has, and its own types.
const PRELUDE: [&str; 61] = [
    "AsMut",
    "AsRef",
    "Box",
    "Clone",
    "Copy",
    "Debug",
    "Default",
    "DoubleEndedIterator",
    "Drop",
    "Eq",
    "Err",
    "ExactSizeIterator",
    "Extend",
    "Fn",
    "FnMut",
    "FnOnce",
    "From",
    "FromIterator",
    "Hash",
    "Into",
    "IntoIterator",
    "Iterator",
    "None",
    "Ok",
    "Option",
    "Ord",
    "PartialEq",
    "PartialOrd",
    "Result",
    "Send",
    "Sized",
    "Some",
    "String",
    "Sync",
    "ToOwned",
    "ToString",
    "TryFrom",
    "TryInto",
    "Unpin",
    "Vec",
    "bool",
    "char",
    "drop",
    "f32",
    "f16",
    "f128",
    "f64",
    "i128",
    "i16",
    "i32",
    "i64",
    "i8",
    "isize",
    "size_of",
    "str",
    "u128",
    "u16",
    "u32",
    "u64",
    "u8",
    "usize",
];

const MACROS: [&str; 34] = [
    "assert",
    "assert_eq",
    "assert_ne",
    "cfg",
    "column",
    "compile_error",
    "concat",
    "dbg",
    "debug_assert",
    "debug_assert_eq",
    "debug_assert_ne",
    "env",
    "eprint",
    "eprintln",
    "file",
    "format",
    "format_args",
    "include",
    "include_bytes",
    "include_str",
    "line",
    "matches",
    "module_path",
    "option_env",
    "panic",
    "print",
    "println",
    "stringify",
    "thread_local",
    "todo",
    "unimplemented",
    "unreachable",
    "vec",
    "write",
];
