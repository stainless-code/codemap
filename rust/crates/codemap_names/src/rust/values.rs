//! From the object of a call to the method. `codemap_rust` has written down the way to the
//! object, as far as the code says it itself, and this walks it over fields, results and
//! elements. See `docs/plans/written-types.md`.
//!
//! What a type of the standard library gives is known only for the few that everybody
//! has: `Vec`, `Option`, a map. A way that leads to anything else ends there.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::rc::Rc;

use codemap_crates::{Crates, Found, Kind, Outside};
use rusqlite::Connection;
use rustc_hash::FxHashMap;
use serde_json::{Map, Value, json};

use super::PRELUDE;
use crate::sql::Columns;

const SYMBOLS: &str = "
    SELECT s.id, s.kind, s.value_type FROM files f CROSS JOIN symbols s ON s.file_path = f.path
    WHERE f.language = 'rust'
      AND (s.value_type IS NOT NULL OR s.kind IN ('function', 'method', 'variant', 'struct'))";

/// A type can hold itself, and an alias can mean itself.
const MOST_STEPS: u32 = 64;

/// Methods that a trait of the project can give to a type from anywhere.
const OF_TRAITS: &str = "
    SELECT m.name, t.name, t.id, m.id FROM symbols t
    CROSS JOIN symbols m ON m.file_path = t.file_path AND m.class_scope_id = t.class_scope_id
    WHERE t.kind = 'trait' AND m.kind = 'method' ORDER BY m.id";

/// What codemap knows of each symbol of Rust.
pub(super) struct Values<'a> {
    crates: &'a Crates,
    symbols: FxHashMap<i64, Symbol>,
    of_traits: FxHashMap<String, Vec<OfTrait>>,
}

/// A method, with its trait.
struct OfTrait {
    name: String,
    symbol: i64,
    method: i64,
}

#[derive(Debug)]
struct Symbol {
    kind: SymbolKind,
    value_type: Option<Box<str>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SymbolKind {
    Function,
    Variant,
    Other,
}

/// `Store` of `Rows<Store>`, as far as somebody knows them.
type Args<'a> = Option<Rc<[Option<Held<'a>>]>>;

/// Where a type is written, and what `Self` and `T` are there: only the object knows it.
#[derive(Clone, Debug, PartialEq)]
struct Place<'a> {
    file: &'a str,
    scope: u32,
    own: Option<i64>,
    args: Args<'a>,
}

/// Where a way has led to so far.
#[derive(Clone, Debug, PartialEq)]
enum Held<'a> {
    /// A value of a type of the project, or of one that has this trait.
    Of(i64, Args<'a>),
    /// `{"[]": "Store"}`
    Known(Rc<Value>, Place<'a>),
    /// A call of it gives what it says, with the type that it belongs to.
    Function(i64, Option<i64>, Args<'a>),
    /// `Pair` of `struct Pair(A);`, and `Kind::Small`. The type, and what has the fields.
    Maker(i64, i64),
    /// `T: Matcher + Reader`
    OneOf(Vec<Self>),
    /// Of the standard library or a package.
    Outside,
}

/// The object of a call, with what it runs.
#[derive(Debug, Default)]
pub(super) struct Called {
    /// `calls.receiver_symbol_id`
    pub(super) object: Option<i64>,
    pub(super) method: Option<i64>,
    /// Nothing of the project has it.
    pub(super) is_outside: bool,
}

impl<'a> Values<'a> {
    pub(super) fn load(db: &Connection, crates: &'a Crates) -> rusqlite::Result<Self> {
        let mut symbols = FxHashMap::default();
        let mut rows = db.prepare(SYMBOLS)?;
        let mut rows = rows.query([])?;
        while let Some(row) = rows.next()? {
            let kind = match row.text(1)? {
                "function" | "method" => SymbolKind::Function,
                "variant" => SymbolKind::Variant,
                _ => SymbolKind::Other,
            };
            let value_type = row.optional_text(2)?.map(Into::into);
            symbols.insert(row.get(0)?, Symbol { kind, value_type });
        }
        let mut of_traits: FxHashMap<String, Vec<OfTrait>> = FxHashMap::default();
        let mut rows = db.prepare(OF_TRAITS)?;
        let mut rows = rows.query([])?;
        while let Some(row) = rows.next()? {
            let one = OfTrait { name: row.get(1)?, symbol: row.get(2)?, method: row.get(3)? };
            of_traits.entry(row.get(0)?).or_default().push(one);
        }
        Ok(Self { crates, symbols, of_traits })
    }

    /// `asked` gets the files that the answer depends on.
    pub(super) fn method<'w>(
        &'w self,
        (file, scope): (&'w str, u32),
        way: &str,
        name: &str,
        asked: &RefCell<BTreeSet<String>>,
    ) -> Called {
        let Ok(way) = serde_json::from_str(way) else { return Called::default() };
        let place = Place { file, scope, own: None, args: None };
        let mut walk =
            Walk { values: self, from: (file, scope), steps: MOST_STEPS, asked: BTreeSet::new() };
        let object = walk.evaluate(&way, &place);
        let mut called = object.map_or_else(Called::default, |object| walk.called(&object, name));
        called.is_outside &= !self.of_traits.contains_key(name);
        let mut asked = asked.borrow_mut();
        for other in walk.asked {
            if !asked.contains(other) {
                asked.insert(other.to_owned());
            }
        }
        called
    }
}

/// What a type has under a name, with the type whose it is.
enum Member<'a> {
    Of(Held<'a>, i64),
    /// `impl From<A>` and `impl From<B>`
    Several,
    /// What `Deref` leads to is a `Vec`, or another one that isn't of the project.
    Behind(Held<'a>),
    Missing,
}

struct Walk<'a> {
    values: &'a Values<'a>,
    /// The call: a trait counts only where somebody has brought it.
    from: (&'a str, u32),
    steps: u32,
    asked: BTreeSet<&'a str>,
}

impl<'a> Walk<'a> {
    fn crates(&self) -> &'a Crates {
        self.values.crates
    }

    fn called(&mut self, object: &Held<'a>, name: &str) -> Called {
        match object {
            Held::Of(typ, _) => match self.member_of(object, name) {
                Member::Of(own, method) => {
                    let object = if let Held::Of(own, _) = own { Some(own) } else { None };
                    Called { object, method: Some(method), is_outside: false }
                }
                Member::Several => Called { object: Some(*typ), ..Called::default() },
                Member::Behind(behind) => self.called(&behind, name),
                // From a derive, or from a trait of another package.
                Member::Missing => Called { object: Some(*typ), method: None, is_outside: true },
            },
            Held::OneOf(all) => {
                let all: Vec<Called> = all.iter().map(|one| self.called(one, name)).collect();
                let mut found = all.into_iter().filter(|one| one.method.is_some());
                match (found.next(), found.next()) {
                    (Some(one), None) => one,
                    _ => Called::default(),
                }
            }
            Held::Known(..) | Held::Outside => Called { is_outside: true, ..Called::default() },
            Held::Function(..) | Held::Maker(..) => Called::default(),
        }
    }

    /// The only method of a type with this name, also behind `Deref`, and whose it is.
    fn member_of(&mut self, object: &Held<'a>, name: &str) -> Member<'a> {
        let mut next = Some(object.clone());
        while let Some(own @ Held::Of(typ, _)) = &next
            && self.count()
        {
            let members = self.crates().members(*typ, name);
            self.asked.extend(members.iter().map(|one| one.file));
            match members[..] {
                [one] => return Member::Of(own.clone(), one.id),
                [] => {}
                _ => return Member::Several,
            }
            next = self.behind_deref(own);
        }
        if let Some(behind @ (Held::Known(..) | Held::OneOf(_))) = next {
            return Member::Behind(behind);
        }
        match self.method_in_scope(name) {
            Some(method) => Member::Of(object.clone(), method),
            None => Member::Missing,
        }
    }

    /// `use crate::ReadExt; file.read_all()`: the type hasn't such a method itself, so it
    /// is that of the only trait which the file has brought for it.
    fn method_in_scope(&mut self, name: &str) -> Option<i64> {
        // Those of the traits that every file has.
        const OF_ALL: [&str; 14] = [
            "as_mut",
            "as_ref",
            "borrow",
            "borrow_mut",
            "clone",
            "cmp",
            "eq",
            "fmt",
            "hash",
            "into",
            "ne",
            "partial_cmp",
            "to_owned",
            "to_string",
        ];
        let (file, scope) = self.from;
        let crates = self.crates();
        let is_there = |one: &&OfTrait| {
            let found = crates.find(file, scope, &one.name).ok();
            found.and_then(|found| found.trait_itself()).is_some_and(|own| own.id == one.symbol)
        };
        let all = self.values.of_traits.get(name).filter(|_| !OF_ALL.contains(&name))?;
        let mut all = all.iter().filter(is_there);
        let only = all.next().filter(|_| all.next().is_none())?;
        let (file, _) = crates.place_of(only.method)?;
        self.asked.insert(file);
        let of_trait = codemap_crates::Member { file, id: only.method };
        Some(crates.for_any(of_trait, name).map_or(only.method, |one| one.id))
    }

    /// `type Target = Store;` in `impl Deref for Guard`
    fn behind_deref(&mut self, held: &Held<'a>) -> Option<Held<'a>> {
        let Held::Of(typ, args) = held else { return None };
        let [target] = self.crates().members(*typ, "Target")[..] else { return None };
        self.written(target.id, Some(*typ), args.clone())
    }

    fn count(&mut self) -> bool {
        self.steps = self.steps.saturating_sub(1);
        self.steps > 0
    }

    fn evaluate(&mut self, way: &Value, place: &Place<'a>) -> Option<Held<'a>> {
        if !self.count() {
            return None;
        }
        match way {
            Value::String(name) => self.type_named(name, place, None),
            Value::Object(types) => {
                if let Some(all) = types.get("one_of").and_then(Value::as_array) {
                    let all = all.iter().filter_map(|one| self.evaluate(one, place)).collect();
                    return Some(Held::OneOf(all));
                }
                if let Some(nth) = types.get("param").and_then(Value::as_u64) {
                    let given = place
                        .args
                        .as_ref()
                        .and_then(|args| args.get(usize::try_from(nth).ok()?)?.clone());
                    return given.or_else(|| self.evaluate(types.get("bound")?, place));
                }
                if let Some(name) = types.get("of").and_then(Value::as_str) {
                    let args = types.get("with")?.as_array()?;
                    let args = args.iter().map(|arg| self.evaluate(arg, place)).collect();
                    return self.type_named(name, place, Some(args));
                }
                Some(Held::Known(Rc::new(way.clone()), place.clone()))
            }
            Value::Array(steps) => {
                let (root, steps) = steps.split_first()?;
                let mut held = match root {
                    Value::String(name) => self.value_named(name, place)?,
                    root => self.evaluate(root.get("type")?, place)?,
                };
                let mut steps = steps.iter().peekable();
                while let Some(step) = steps.next() {
                    held = match step.as_str().and_then(|step| step.strip_prefix('.')) {
                        Some(name) if steps.next_if(|next| next.is_array()).is_some() => {
                            self.result_of_method(&held, name)?
                        }
                        Some(name) => self.field(&held, name)?,
                        None => self.result(&held)?,
                    };
                }
                Some(held)
            }
            _ => None,
        }
    }

    /// The type of a symbol, as it is written there.
    fn written(&mut self, symbol: i64, own: Option<i64>, args: Args<'a>) -> Option<Held<'a>> {
        let written = self.values.symbols.get(&symbol)?.value_type.as_deref()?;
        let way: Value = serde_json::from_str(written).ok()?;
        let (file, scope) = self.crates().place_of(symbol)?;
        self.asked.insert(file);
        self.evaluate(&way, &Place { file, scope, own, args })
    }

    fn find(&mut self, path: &str, place: &Place<'a>) -> Result<Found<'a>, Outside<'a>> {
        let found = self.crates().find(place.file, place.scope, path)?;
        self.asked.extend(found.items.iter().map(|item| item.file));
        Ok(found)
    }

    fn type_named(&mut self, path: &str, place: &Place<'a>, args: Args<'a>) -> Option<Held<'a>> {
        if path == "Self"
            && let Some(own) = place.own
        {
            return Some(Held::Of(own, place.args.clone()));
        }
        let found = match self.find(path, place) {
            Ok(found) => found,
            Err(Outside::StandardLibrary | Outside::Package) => return Some(Held::Outside),
            Err(Outside::Unknown) => {
                return PRELUDE.contains(&path).then_some(Held::Outside);
            }
            Err(Outside::MissingIn(_)) => return None,
        };
        let owner = found.owner()?;
        match found.rest[..] {
            [] if owner.kind == Kind::Alias => self.written(owner.id, None, args),
            // `Kind::Wide { left: 1 }` is a `Kind`.
            [] | [_] => Some(Held::Of(owner.id, args)),
            _ => None,
        }
    }

    /// `open`, `Store::new`, `LIMIT` or `Kind::Small`.
    fn value_named(&mut self, path: &str, place: &Place<'a>) -> Option<Held<'a>> {
        let Ok(found) = self.find(path, place) else { return self.maker_outside(path, place) };
        if let Some(value) = found.value() {
            return if value.kind == Kind::Type {
                Some(Held::Maker(value.id, value.id))
            } else {
                self.value_of(value.id, None, None)
            };
        }
        let owner = found.owner()?;
        let [name] = found.rest[..] else { return None };
        let (owner, args) = match owner.kind {
            Kind::Alias => match self.written(owner.id, None, None)? {
                Held::Of(owner, args) => (owner, args),
                _ => return None,
            },
            _ => (owner.id, None),
        };
        let members = self.crates().members(owner, name);
        self.asked.extend(members.iter().map(|one| one.file));
        let mut all = members.iter().map(|one| one.id);
        let Some(first) = all.next() else {
            // `#[derive(Default)]`. The project may have no such name of its own.
            return path.ends_with("::default").then_some(Held::Maker(owner, owner));
        };
        let first = self.value_of(first, Some(owner), args.clone())?;
        // All `From::from` of a type give the same.
        for other in all {
            let other = self.value_of(other, Some(owner), args.clone())?;
            if self.result(&other) != self.result(&first) {
                return None;
            }
        }
        Some(first)
    }

    /// `Vec::new` gives a `Vec`. What another function from elsewhere gives can be of the
    /// project, `mem::take(&mut store)`, and so can what a `ManuallyDrop::new(store)` has.
    fn maker_outside(&mut self, path: &str, place: &Place<'a>) -> Option<Held<'a>> {
        let (typ, name) = path.rsplit_once("::")?;
        let is_standard = PRELUDE.contains(&typ)
            || matches!(self.find(typ, place), Err(Outside::StandardLibrary));
        let is_plain = is_standard
            && matches!(name, "default" | "new" | "with_capacity")
            && !["LazyCell", "LazyLock", "ManuallyDrop"].iter().any(|one| typ.ends_with(one));
        is_plain.then(|| Held::Known(Rc::new(json!({ "()": typ })), place.clone()))
    }

    fn value_of(&mut self, symbol: i64, own: Option<i64>, args: Args<'a>) -> Option<Held<'a>> {
        match self.values.symbols.get(&symbol)?.kind {
            SymbolKind::Function => Some(Held::Function(symbol, own, args)),
            SymbolKind::Variant => Some(Held::Maker(own?, symbol)),
            SymbolKind::Other => self.written(symbol, own, args),
        }
    }

    /// What a call of it gives.
    fn result(&mut self, held: &Held<'a>) -> Option<Held<'a>> {
        match held {
            Held::Function(symbol, own, args) => self.written(*symbol, *own, args.clone()),
            &Held::Maker(typ, _) => Some(Held::Of(typ, None)),
            Held::Known(known, place) => self.evaluate(known.get("()")?, place),
            Held::Of(..) | Held::OneOf(_) | Held::Outside => None,
        }
    }

    fn field(&mut self, held: &Held<'a>, name: &str) -> Option<Held<'a>> {
        match held {
            Held::Of(typ, args) => {
                if !self.count() {
                    return None;
                }
                if let Some(field) = self.crates().field(*typ, name) {
                    self.asked.insert(field.file);
                    return self.written(field.id, Some(*typ), args.clone());
                }
                // `self.0` of `struct Pair(A);`
                if let Some(Held::Known(fields, place)) = self.written(*typ, None, args.clone())
                    && let Some(typ) = fields.get(name)
                {
                    return self.evaluate(typ, &place);
                }
                let behind = self.behind_deref(held)?;
                self.field(&behind, name)
            }
            // `Kind::Small(a)` and `Point { x }` name the fields of what they make.
            &Held::Maker(typ, symbol) if typ == symbol => self.field(&Held::Of(typ, None), name),
            &Held::Maker(typ, symbol) => {
                let Held::Known(fields, place) = self.written(symbol, Some(typ), None)? else {
                    return None;
                };
                self.evaluate(fields.get(name)?, &place)
            }
            Held::Known(known, place) => {
                if name == "each" {
                    return self.each(known, place);
                }
                self.evaluate(known.get(name)?, place)
            }
            Held::Function(..) | Held::OneOf(_) | Held::Outside => None,
        }
    }

    fn each(&mut self, known: &Value, place: &Place<'a>) -> Option<Held<'a>> {
        if let Some(key) = known.get("{}") {
            let pair = json!({ "0": key, "1": known.get("[]") });
            return Some(Held::Known(Rc::new(pair), place.clone()));
        }
        self.evaluate(known.get("[]").or_else(|| known.get("?"))?, place)
    }

    fn result_of_method(&mut self, held: &Held<'a>, name: &str) -> Option<Held<'a>> {
        match held {
            Held::Of(..) => match self.member_of(held, name) {
                Member::Of(Held::Of(own, args), method) => self.written(method, Some(own), args),
                Member::Behind(behind) => self.result_of_method(&behind, name),
                Member::Missing => KEEPS.contains(&name).then(|| held.clone()),
                Member::Of(..) | Member::Several => None,
            },
            Held::OneOf(_) => {
                let method = self.called(held, name).method?;
                self.written(method, None, None)
            }
            Held::Known(known, place) => {
                if let Some(own) = known.get(name) {
                    return self.evaluate(own.get("()")?, place);
                }
                match gives(known.as_object()?, name)? {
                    Gives::Same => Some(held.clone()),
                    Gives::This(way) => self.evaluate(&way, place),
                }
            }
            Held::Function(..) | Held::Maker(..) | Held::Outside => None,
        }
    }
}

/// A type that doesn't say something else about them gives itself, or a view of itself.
const KEEPS: [&str; 11] = [
    "as_mut",
    "as_ref",
    "borrow",
    "borrow_mut",
    "by_ref",
    "clone",
    "deref",
    "deref_mut",
    "get_mut",
    "to_owned",
    "unwrap_or_clone",
];

enum Gives {
    Same,
    This(Value),
}

/// What the methods of `Vec`, `Option` and a map give, as far as it is one of their own.
/// <https://doc.rust-lang.org/std/iter/trait.Iterator.html>
fn gives(known: &Map<String, Value>, name: &str) -> Option<Gives> {
    let this = |way: Value| Some(Gives::This(way));
    if let Some(inner) = known.get("?") {
        return match name {
            "as_deref" | "as_deref_mut" | "as_mut" | "as_ref" | "clone" | "cloned" | "context"
            | "copied" | "err_into" | "filter" | "inspect" | "inspect_err" | "map_err" | "ok"
            | "ok_or" | "ok_or_else" | "or" | "or_else" | "replace" | "take" | "take_if"
            | "with_context" | "xor" => Some(Gives::Same),
            "expect" | "get_or_insert" | "get_or_insert_with" | "insert" | "unwrap"
            | "unwrap_or" | "unwrap_or_default" | "unwrap_or_else" | "unwrap_unchecked"
            // `Option<Option<T>>`
            | "flatten" => this(inner.clone()),
            "into_iter" | "iter" | "iter_mut" => this(json!({ "[]": inner })),
            _ => None,
        };
    }
    let one = known.get("[]")?;
    if let Some(key) = known.get("{}") {
        let pair = || json!({ "[]": { "0": key, "1": one } });
        return match name {
            "clone" => Some(Gives::Same),
            "get" | "get_mut" | "insert" | "remove" => this(json!({ "?": one })),
            "into_values" | "values" | "values_mut" => this(json!({ "[]": one })),
            "into_keys" | "keys" => this(json!({ "[]": key })),
            "drain" | "into_iter" | "iter" | "iter_mut" | "range" => this(pair()),
            "entry" => {
                let held = json!({ "()": one });
                this(json!({
                    "or_default": held, "or_insert": held, "or_insert_with": held,
                    "or_insert_with_key": held,
                }))
            }
            _ => None,
        };
    }
    match name {
        "as_mut" | "as_mut_slice" | "as_ref" | "as_slice" | "by_ref" | "chain" | "clone"
        | "cloned" | "copied" | "cycle" | "drain" | "filter" | "fuse" | "inspect"
        | "into_boxed_slice" | "into_iter" | "into_par_iter" | "iter" | "iter_mut" | "par_iter"
        | "peekable" | "rev" | "skip" | "skip_while" | "split_off" | "step_by" | "take"
        | "take_while" | "to_owned" | "to_vec" => Some(Gives::Same),
        "back" | "back_mut" | "find" | "first" | "first_mut" | "front" | "front_mut" | "get"
        | "get_mut" | "last" | "last_mut" | "max" | "max_by" | "max_by_key" | "min" | "min_by"
        | "min_by_key" | "next" | "next_back" | "next_if" | "nth" | "nth_back" | "peek"
        | "peek_mut" | "pop" | "pop_back" | "pop_first" | "pop_front" | "pop_last" | "reduce"
        | "rfind" => this(json!({ "?": one })),
        "remove" | "swap_remove" => this(one.clone()),
        "chunks" | "chunks_exact" | "windows" => this(json!({ "[]": { "[]": one } })),
        "enumerate" => this(json!({ "[]": { "0": "usize", "1": one } })),
        "zip" => this(json!({ "[]": { "0": one } })),
        _ => None,
    }
}
