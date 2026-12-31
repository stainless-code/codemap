//! What a value is, as far as the code itself says it: `self.repo.save()` leads to one
//! method for whoever knows what `repo` is.
//!
//! Which type a name means depends on other files. So this only writes down a way, in the
//! format of `symbols.value_type` and `calls.receiver_type` (`docs/plans/written-types.md`),
//! and `codemap_names` walks it. In Rust, these agreements belong to it:
//!
//! - A call goes through `&`, `Box`, `Rc`, `Arc` and `Pin`, so they are left out.
//! - `Vec<T>` is `{"[]": T}`, a map `{"{}": K, "[]": V}`, and a tuple has `0` and `1`.
//! - `Option<T>` and `Result<T, E>` are `{"?": T}`.
//! - `{"of": "Rows", "with": ["Store"]}` is a `Rows<Store>`, and `{"param": 0}` the first
//!   of these types where `Rows` is declared, with what is known about any of them as
//!   `bound`.
//! - `.each` is what a loop or a function gets, one after the other: `x` in
//!   `list.iter().map(|x| …)`.

use ra_ap_syntax::ast::{self, HasArgList, HasGenericArgs, HasTypeBounds};
use serde_json::{Value, json};

use crate::walk::{Local, Walk};

/// Longer ones are left out, as `Way::to_json` in `codemap_facts` does it.
const LONGEST: usize = 200;
/// Each call of a long chain asks for its object, so none goes back to the start.
const MOST_STEPS: u32 = 16;

const POINTERS: [&str; 9] =
    ["Arc", "Box", "Cow", "LazyCell", "LazyLock", "Pin", "Rc", "Ref", "RefMut"];
const GUARDS: [&str; 5] =
    ["MutexGuard", "OwnedMutexGuard", "RwLockReadGuard", "RwLockWriteGuard", "ManuallyDrop"];
const LISTS: [&str; 12] = [
    "BTreeSet",
    "BinaryHeap",
    "FxHashSet",
    "HashSet",
    "IndexSet",
    "IntoIter",
    "Iter",
    "LinkedList",
    "Peekable",
    "SmallVec",
    "Vec",
    "VecDeque",
];
const MAPS: [&str; 5] = ["BTreeMap", "DashMap", "FxHashMap", "HashMap", "IndexMap"];
/// Traits that have a type for what comes out of them.
const ITERATORS: [&str; 7] = [
    "DoubleEndedIterator",
    "ExactSizeIterator",
    "FusedIterator",
    "IntoIterator",
    "Iterator",
    "ParallelIterator",
    "Stream",
];
/// They say nothing about what a type can do.
const MARKERS: [&str; 9] =
    ["Clone", "Copy", "Debug", "Eq", "PartialEq", "Send", "Sized", "Sync", "Unpin"];
/// They give each one to the function that they get.
const EACH: [&str; 34] = [
    "all",
    "and_then",
    "any",
    "filter",
    "filter_map",
    "find",
    "find_map",
    "flat_map",
    "for_each",
    "inspect",
    "is_none_or",
    "is_ok_and",
    "is_some_and",
    "map",
    "map_or",
    "map_or_else",
    "map_while",
    "max_by",
    "max_by_key",
    "min_by",
    "min_by_key",
    "partition",
    "position",
    "retain",
    "rposition",
    "scan",
    "skip_while",
    "sort_by",
    "sort_by_key",
    "sort_unstable_by",
    "sort_unstable_by_key",
    "take_if",
    "take_while",
    "try_for_each",
];

/// A way with one more step.
fn with(way: Value, step: Value) -> Value {
    match way {
        Value::Array(mut steps) => {
            steps.push(step);
            Value::Array(steps)
        }
        typ => json!([{ "type": typ }, step]),
    }
}

fn member(way: Value, name: &str) -> Value {
    with(way, format!(".{name}").into())
}

fn called(way: Value) -> Value {
    with(way, json!([]))
}

pub(crate) fn as_text(way: &Value) -> Option<String> {
    let text = way.to_string();
    (text.len() <= LONGEST).then_some(text)
}

/// For the way to an object: where a call stands, nobody knows more about a `T` than its
/// bound.
pub(crate) fn from_inside(way: Value) -> Value {
    match way {
        Value::Object(mut types) if types.contains_key("param") => {
            types.remove("bound").unwrap_or_default()
        }
        Value::Object(types) => {
            types.into_iter().map(|(name, typ)| (name, from_inside(typ))).collect()
        }
        Value::Array(steps) => steps.into_iter().map(from_inside).collect(),
        way => way,
    }
}

impl Walk<'_> {
    /// A written type.
    pub(crate) fn typ(&self, typ: &ast::Type) -> Option<Value> {
        match typ {
            ast::Type::PathType(one) => self.type_of_path(&one.path()?),
            ast::Type::RefType(one) => self.typ(&one.ty()?),
            ast::Type::PtrType(one) => self.typ(&one.ty()?),
            ast::Type::ParenType(one) => self.typ(&one.ty()?),
            ast::Type::ArrayType(one) => Some(json!({ "[]": self.typ(&one.ty()?)? })),
            ast::Type::SliceType(one) => Some(json!({ "[]": self.typ(&one.ty()?)? })),
            ast::Type::TupleType(one) => {
                let fields = one.fields().map(|field| self.typ(&field));
                numbered(fields)
            }
            ast::Type::ImplTraitType(one) => self.bounds(one.type_bound_list()),
            ast::Type::DynTraitType(one) => self.bounds(one.type_bound_list()),
            ast::Type::FnPtrType(one) => Some(json!({ "()": self.typ(&one.ret_type()?.ty()?)? })),
            _ => None,
        }
    }

    fn type_of_path(&self, path: &ast::Path) -> Option<Value> {
        let segment = path.segment()?;
        let names = self.segments(path)?;
        let (name, _) = *names.last()?;
        let is_plain = names.len() == 1;
        if is_plain && let Some(local) = self.local(name) {
            return if let Local::TypeParameter(bound) = local {
                bound.as_deref().cloned()
            } else {
                None
            };
        }
        // `T::Item` and `Self::Output` are what others say.
        if !is_plain && (names[0].0 == "Self" || self.is_type_parameter(names[0].0)) {
            return None;
        }
        let written = Some(Value::from(crate::paths::joined(&names)));
        let list = segment.generic_arg_list();
        let args: Vec<ast::Type> = list
            .iter()
            .flat_map(ast::GenericArgList::generic_args)
            .filter_map(|arg| if let ast::GenericArg::TypeArg(one) = arg { one.ty() } else { None })
            .collect();
        let [first, ..] = &args[..] else { return written };
        let with_args = || {
            let args: Vec<Option<Value>> = args.iter().map(|arg| self.typ(arg)).collect();
            let has_any = args.iter().any(Option::is_some);
            if has_any { Some(json!({ "of": written, "with": args })) } else { written.clone() }
        };
        // Each project has a `Result` of its own, and it is one.
        if matches!(name, "Option" | "Result") {
            return Some(json!({ "?": self.typ(first)? }));
        }
        let origin = if is_plain { self.origins.get(name).copied() } else { Some(names[0].0) };
        let is_plain_lock = matches!(origin, Some("parking_lot" | "tokio" | "spin" | "async_lock"));
        // One of the project, or of another package that nobody knows here.
        let is_known = matches!(
            origin,
            None | Some(
                "std"
                    | "core"
                    | "alloc"
                    | "collections"
                    | "sync"
                    | "rc"
                    | "cell"
                    | "rustc_hash"
                    | "indexmap"
                    | "smallvec"
            )
        );
        if !is_known && !is_plain_lock {
            return with_args();
        }
        if POINTERS.contains(&name) || GUARDS.contains(&name) {
            return self.typ(first);
        }
        if LISTS.contains(&name) {
            return Some(json!({ "[]": self.typ(first)? }));
        }
        if MAPS.contains(&name) {
            let key = self.typ(first).unwrap_or(Value::Null);
            return Some(json!({ "{}": key, "[]": self.typ(args.get(1)?)? }));
        }
        Some(match name {
            "Mutex" | "RwLock" => {
                let held = self.typ(first)?;
                let held = if is_plain_lock { held } else { json!({ "?": held }) };
                let method = if name == "Mutex" { &["lock"][..] } else { &["read", "write"] };
                method.iter().map(|name| ((*name).to_owned(), json!({ "()": held }))).collect()
            }
            "RefCell" => {
                let held = json!({ "()": self.typ(first)? });
                json!({ "borrow": held, "borrow_mut": held })
            }
            "OnceCell" | "OnceLock" => {
                let held = self.typ(first)?;
                json!({ "get": { "()": { "?": held } }, "get_or_init": { "()": held } })
            }
            _ => return with_args(),
        })
    }

    /// `T: Matcher + Clone`: the traits that say what it can do.
    fn bounds(&self, list: Option<ast::TypeBoundList>) -> Option<Value> {
        let mut found = Vec::new();
        for bound in list?.bounds() {
            if let Some(ast::Type::PathType(one)) = bound.ty() {
                found.extend(self.bound(&one.path()?));
            }
        }
        match found.len() {
            0 => None,
            1 => found.pop(),
            _ => Some(json!({ "one_of": found })),
        }
    }

    fn bound(&self, path: &ast::Path) -> Option<Value> {
        let segment = path.segment()?;
        let name = segment.name_ref()?;
        let name = self.name_of_ref(&name);
        if name.starts_with("Fn")
            && let Some(result) = segment.ret_type()
        {
            return Some(json!({ "()": self.typ(&result.ty()?)? }));
        }
        if ITERATORS.contains(&name) {
            let list = segment.generic_arg_list()?;
            let item = list.generic_args().find_map(|arg| {
                let ast::GenericArg::AssocTypeArg(one) = arg else { return None };
                one.ty()
            });
            return Some(json!({ "[]": self.typ(&item?)? }));
        }
        (!MARKERS.contains(&name)).then(|| self.written(path).map(Value::from)).flatten()
    }

    /// All that is said about `T` of `<T: Matcher>` and of `where T: Matcher`.
    pub(crate) fn bounds_of(
        &self,
        name: &str,
        own: Option<ast::TypeBoundList>,
        more: Option<&ast::WhereClause>,
    ) -> Option<Value> {
        let more = more.into_iter().flat_map(ast::WhereClause::predicates);
        let more = more.filter(|one| one.ty().is_some_and(|typ| self.text_of(&typ) == name));
        let lists = std::iter::once(own).chain(more.map(|one| one.type_bound_list()));
        let mut all = lists.filter_map(|list| self.bounds(list));
        let first = all.next()?;
        // Two lists for one name are rare.
        all.next().is_none().then_some(first)
    }

    /// The types of `struct Pair(A, B)` and `Kind::Pair { left: A }`.
    pub(crate) fn types_of_fields(&self, fields: Option<&ast::FieldList>) -> Option<Value> {
        match fields? {
            ast::FieldList::TupleFieldList(list) => {
                numbered(list.fields().map(|field| self.typ(&field.ty()?)))
            }
            ast::FieldList::RecordFieldList(list) => {
                let fields = list.fields().filter_map(|field| {
                    let name = ast::HasName::name(&field)?;
                    Some((self.name_of(&name).to_owned(), self.typ(&field.ty()?)?))
                });
                let fields: serde_json::Map<_, _> = fields.collect();
                (!fields.is_empty()).then_some(Value::Object(fields))
            }
        }
    }

    /// The way to a value.
    pub(crate) fn value(&self, value: &ast::Expr) -> Option<Value> {
        self.value_in(value, MOST_STEPS)
    }

    fn value_in(&self, value: &ast::Expr, steps: u32) -> Option<Value> {
        let steps = steps.checked_sub(1)?;
        match value {
            ast::Expr::PathExpr(one) => {
                let names = self.segments(&one.path()?)?;
                let (first, _) = names[0];
                if names.len() > 1 {
                    let is_known = !self.is_type_parameter(first);
                    return is_known.then(|| json!([crate::paths::joined(&names)]));
                }
                match self.local(first) {
                    Some(Local::Variable(way)) => way.as_deref().cloned(),
                    Some(Local::TypeParameter(_)) => None,
                    None => Some(json!([first])),
                }
            }
            ast::Expr::FieldExpr(one) => {
                let name = one.name_ref()?;
                Some(member(self.value_in(&one.expr()?, steps)?, self.name_of_ref(&name)))
            }
            ast::Expr::MethodCallExpr(one) => {
                let name = one.name_ref()?;
                let object = self.value_in(&one.receiver()?, steps)?;
                if self.is_of_pin(one) {
                    return Some(object);
                }
                Some(called(member(object, self.name_of_ref(&name))))
            }
            ast::Expr::CallExpr(one) => self.result_of(one, steps),
            ast::Expr::RecordExpr(one) => self.type_of_path(&one.path()?),
            ast::Expr::TryExpr(one) => Some(member(self.value_in(&one.expr()?, steps)?, "?")),
            // What it gives is what the function says that it returns.
            ast::Expr::AwaitExpr(one) => self.value_in(&one.expr()?, steps),
            ast::Expr::RefExpr(one) => self.value_in(&one.expr()?, steps),
            ast::Expr::ParenExpr(one) => self.value_in(&one.expr()?, steps),
            ast::Expr::PrefixExpr(one) if one.op_kind() == Some(ast::UnaryOp::Deref) => {
                self.value_in(&one.expr()?, steps)
            }
            ast::Expr::IndexExpr(one) => {
                let list = self.value_in(&one.base()?, steps)?;
                let is_part = matches!(one.index(), Some(ast::Expr::RangeExpr(_)));
                Some(if is_part { list } else { member(list, "[]") })
            }
            ast::Expr::CastExpr(one) => self.typ(&one.ty()?),
            ast::Expr::Literal(one) => {
                matches!(one.kind(), ast::LiteralKind::String(_)).then(|| "str".into())
            }
            ast::Expr::MacroExpr(one) => {
                let name = one.macro_call()?.path()?.segment()?.name_ref()?;
                (self.name_of_ref(&name) == "format").then(|| "String".into())
            }
            ast::Expr::TupleExpr(one) => {
                numbered(one.fields().map(|field| self.value_in(&field, steps)))
            }
            _ => None,
        }
    }

    fn result_of(&self, call: &ast::CallExpr, steps: u32) -> Option<Value> {
        let callee = call.expr()?;
        let ast::Expr::PathExpr(path) = &callee else {
            return Some(called(self.value_in(&callee, steps)?));
        };
        let names = self.segments(&path.path()?)?;
        let names: Vec<&str> = names.iter().map(|(name, _)| *name).collect();
        let first = || self.value_in(&call.arg_list()?.args().next()?, steps);
        match names[..] {
            ["Some" | "Ok"] => Some(json!({ "?": first()? })),
            [.., "Arc" | "Box" | "Pin" | "Rc", "new" | "clone"] | [.., "Box", "pin"] => first(),
            _ => Some(called(self.value_in(&callee, steps)?)),
        }
    }

    /// With `self: Pin<&mut Self>`, `self.get_mut()` is a method of `Pin`, whatever the
    /// type has.
    pub(crate) fn is_of_pin(&self, call: &ast::MethodCallExpr) -> bool {
        const OF_PIN: [&str; 7] =
            ["as_mut", "as_ref", "get_mut", "get_ref", "get_unchecked_mut", "into_ref", "set"];
        let is_self = matches!(call.receiver(), Some(ast::Expr::PathExpr(one))
            if one.path().is_some_and(|path| self.text_of(&path) == "self"));
        self.is_pinned
            && is_self
            && call.name_ref().is_some_and(|name| OF_PIN.contains(&self.name_of_ref(&name)))
    }

    /// One of what a loop goes through.
    pub(crate) fn element(&self, list: &ast::Expr) -> Option<Value> {
        Some(member(self.value(list)?, "each"))
    }

    /// What a function gets that somebody gives to `list.iter().map(…)`.
    pub(crate) fn each_of(&self, call: &ast::MethodCallExpr) -> Option<Value> {
        let name = call.name_ref()?;
        let gets_each = EACH.contains(&self.name_of_ref(&name));
        Some(member(self.value(&call.receiver()?).filter(|_| gets_each)?, "each"))
    }

    /// Gives a name to each variable of a pattern, with what is known about it.
    pub(crate) fn bind(&mut self, pattern: &ast::Pat, given: Option<&Value>) {
        let nth = |at: usize| given.map(|given| member(given.clone(), &at.to_string()));
        match pattern {
            ast::Pat::IdentPat(one) => {
                if let Some(name) = self.variable_of(one) {
                    self.locals.push((name, Local::Variable(given.cloned().map(Into::into))));
                }
                if let Some(inner) = one.pat() {
                    self.bind(&inner, given);
                }
            }
            ast::Pat::TupleStructPat(one) => {
                let path = one.path().and_then(|path| self.written(&path));
                for (at, field) in one.fields().enumerate() {
                    let given = match path.as_deref() {
                        Some("Some" | "Ok") => given.map(|given| member(given.clone(), "?")),
                        Some("Err") | None => None,
                        Some(path) => Some(member(json!([path]), &at.to_string())),
                    };
                    // `Rows(first, .., last)`: nobody knows which one the last is.
                    let given = given.filter(|_| one.fields().take(at).all(|one| !is_rest(&one)));
                    self.bind(&field, given.as_ref());
                }
            }
            ast::Pat::RecordPat(one) => {
                let path = one.path().and_then(|path| self.written(&path));
                let fields = one.record_pat_field_list();
                for field in fields.iter().flat_map(ast::RecordPatFieldList::fields) {
                    let Some(inner) = field.pat() else { continue };
                    let name = match (&inner, field.name_ref()) {
                        (_, Some(name)) => Some(self.name_of_ref(&name)),
                        (ast::Pat::IdentPat(one), None) => {
                            ast::HasName::name(one).map(|name| self.name_of(&name))
                        }
                        _ => None,
                    };
                    let given = path.as_ref().zip(name);
                    let given = given.map(|(path, name)| member(json!([path]), name));
                    self.bind(&inner, given.as_ref());
                }
            }
            ast::Pat::TuplePat(one) => {
                for (at, field) in one.fields().enumerate() {
                    let is_known = one.fields().take(at).all(|one| !is_rest(&one));
                    self.bind(&field, nth(at).filter(|_| is_known).as_ref());
                }
            }
            ast::Pat::SlicePat(one) => {
                let each = given.map(|given| member(given.clone(), "[]"));
                for part in one.pats() {
                    // `[first, rest @ ..]`
                    let is_list = matches!(&part, ast::Pat::IdentPat(one) if one.pat().is_some());
                    self.bind(&part, if is_list { given } else { each.as_ref() });
                }
            }
            ast::Pat::RefPat(one) => self.bind_inner(one.pat(), given),
            ast::Pat::ParenPat(one) => self.bind_inner(one.pat(), given),
            ast::Pat::BoxPat(one) => self.bind_inner(one.pat(), given),
            // Each side binds the same names.
            ast::Pat::OrPat(one) => self.bind_inner(one.pats().next(), given),
            _ => {}
        }
    }

    fn bind_inner(&mut self, pattern: Option<ast::Pat>, given: Option<&Value>) {
        if let Some(pattern) = pattern {
            self.bind(&pattern, given);
        }
    }
}

const fn is_rest(pattern: &ast::Pat) -> bool {
    matches!(pattern, ast::Pat::RestPat(_))
}

/// `{"0": A, "1": B}`, without those that say nothing.
fn numbered(all: impl Iterator<Item = Option<Value>>) -> Option<Value> {
    let known = all.enumerate().filter_map(|(at, one)| Some((at.to_string(), one?)));
    let known: serde_json::Map<_, _> = known.collect();
    (!known.is_empty()).then_some(Value::Object(known))
}
