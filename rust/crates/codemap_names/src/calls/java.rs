//! Which method a call of Java runs, as far as the types say it that somebody wrote.
//!
//! The walk is the shared one. A method is a step with its number of arguments, `.open(2)`:
//! a field and methods with other parameters can have the same name.

use rustc_hash::FxHashSet;

use super::class_members::Owner;
use super::receivers::{Class, Object, ObjectKind, Place, Receivers, Result};
use super::{Answer, Resolver, UNKNOWN};
use crate::index::{Found, TypeId};
use crate::texts::{File, Name};

pub(super) struct JavaCall<'a> {
    pub(super) file: File,
    pub(super) scope: u32,
    pub(super) callee: &'a str,
    pub(super) args: u32,
    pub(super) is_method: bool,
    pub(super) is_constructor: bool,
    /// The way to the object. In `new Base() { … }`, also for a call without one.
    pub(super) way: Option<&'a str>,
}

/// A member of a type, by its signature.
#[derive(Clone, Debug)]
pub(super) struct JavaMember {
    pub(super) id: i64,
    pub(super) is_method: bool,
    params: Option<Params>,
}

#[derive(Clone, Debug)]
struct Params {
    /// Without what stands in `<…>`.
    types: Vec<String>,
    /// `String... names`
    has_rest: bool,
}

/// What a name with so many arguments leads to in a type.
enum Method {
    One {
        id: i64,
        owner: Owner,
    },
    /// Some that a type declares with other parameters each.
    Several {
        ids: Vec<i64>,
        owner: Owner,
    },
    /// Some that nobody can tell apart, and one of them is of a library or of another type.
    Open,
    /// A library declares it. Perhaps a class of it, whose methods count before those of
    /// interfaces.
    Outside {
        in_class: bool,
    },
    Nothing,
}

/// What every object has.
const OF_OBJECT: [&str; 9] = [
    "clone",
    "equals",
    "finalize",
    "getClass",
    "hashCode",
    "notify",
    "notifyAll",
    "toString",
    "wait",
];
/// Their methods give nothing back that belongs to a project.
const PLAIN: [&str; 14] = [
    "Boolean",
    "Byte",
    "Character",
    "CharSequence",
    "Double",
    "Float",
    "Integer",
    "Long",
    "Math",
    "Number",
    "Short",
    "String",
    "StringBuffer",
    "StringBuilder",
];
/// But for these.
const NOT_PLAIN: [&str; 6] =
    ["chars", "codePoints", "describeConstable", "lines", "resolveConstantDesc", "transform"];

impl JavaMember {
    pub(super) fn new(id: i64, is_method: bool, signature: &str) -> Self {
        Self { id, is_method, params: if is_method { Params::of(signature) } else { None } }
    }

    /// `Pair { … }` in a record says nothing about its parameters.
    fn fits(&self, args: Option<u32>) -> bool {
        let Some(args) = args else { return self.is_method };
        self.is_method
            && self.params.as_ref().is_none_or(|params| {
                let count = params.types.len();
                let args = args as usize;
                args == count || params.has_rest && args + 1 >= count
            })
    }

    /// Whether this method replaces that one of a base. A `T` there can be any type here, but
    /// no `int`.
    fn overrides(&self, base: &Self) -> bool {
        let (Some(own), Some(base)) = (&self.params, &base.params) else { return true };
        own.types.len() == base.types.len()
            && own.types.iter().zip(&base.types).all(|(own, base)| {
                let is_param = base.len() <= 2 || base.len() <= 4 && base.ends_with("[]");
                let is_type = own.starts_with(char::is_uppercase)
                    && own.ends_with("[]") == base.ends_with("[]");
                last_part(own) == last_part(base) || is_param && is_type
            })
    }
}

/// `Entry` of `Map.Entry`
fn last_part(typ: &str) -> &str {
    typ.rsplit('.').next().unwrap_or(typ)
}

impl Params {
    /// Of `void send(Map<String, Integer> all, String... names) throws Problem`.
    fn of(signature: &str) -> Option<Self> {
        let (_, list) = signature.split_once('(')?;
        let mut depth = 0_u32;
        let mut params = vec![String::new()];
        for c in list.chars() {
            match c {
                '(' | '<' | '{' => depth += 1,
                ')' if depth == 0 => break,
                ')' | '>' | '}' => depth = depth.saturating_sub(1),
                ',' if depth == 0 => params.push(String::new()),
                _ if depth == 0 => params.last_mut()?.push(c),
                _ => {}
            }
        }
        let has_rest = params.last()?.contains("...");
        let types = params.iter().filter_map(|param| type_of_param(param)).collect();
        Some(Self { types, has_rest })
    }
}

/// `String[]` of `final @Name String all[]`.
fn type_of_param(param: &str) -> Option<String> {
    let param = param.replace("...", "[] ");
    let mut words =
        param.split_whitespace().filter(|word| *word != "final" && !word.starts_with('@'));
    let typ = words.next()?;
    let dimensions = words.map(|word| word.matches("[]").count()).sum::<usize>();
    Some(format!("{typ}{}", "[]".repeat(dimensions)))
}

/// `open` and 2 of `open(2)`
fn method_of(step: &str) -> Option<(&str, u32)> {
    let (name, args) = step.strip_suffix(')')?.split_once('(')?;
    Some((name, args.parse().ok()?))
}

impl Resolver<'_> {
    pub(super) fn java(&mut self, call: &JavaCall) -> rusqlite::Result<Answer> {
        let &JavaCall { file, scope, callee, args, is_method, is_constructor, way } = call;
        self.receivers.members.reads.start(file);
        if is_constructor {
            return self.java_constructor(call);
        }
        let name = callee.rsplit('.').next().unwrap_or(callee);
        let object = match way {
            Some(way) => self.receivers.java_object(file, scope, way)?,
            None => None,
        };
        let mut found = Method::Nothing;
        let mut receiver = None;
        match object.map(|object| object.kind) {
            Some(ObjectKind::Instance(class) | ObjectKind::Class(class)) => {
                receiver = class.id;
                found = self.receivers.java_method(class, name, Some(args))?;
            }
            Some(ObjectKind::Outside { .. }) if is_method => {
                found = Method::Outside { in_class: false };
            }
            None if way.is_some() => return Ok(UNKNOWN),
            _ => {}
        }
        // `run()` in a class without a name is one of its base, or one of those around.
        let is_open = matches!(found, Method::Nothing | Method::Outside { .. });
        if !is_method && is_open {
            (found, receiver) = self.receivers.java_method_around(file, scope, name, Some(args))?;
        }
        Ok(match found {
            Method::One { id, owner } => {
                Answer::found(file, id, owner.file, receiver.filter(|_| is_method))
            }
            // They say who may be meant: the methods of this type with the name.
            Method::Several { owner, .. } => {
                Answer { receiver: self.receivers.java_symbol(owner), ..UNKNOWN }
            }
            Method::Outside { .. } => Answer { kind: Some("library"), ..UNKNOWN },
            Method::Open | Method::Nothing => UNKNOWN,
        })
    }

    /// The method that `Limits::check` means, where nobody calls it.
    pub(super) fn java_method_as_value(
        &mut self,
        file: File,
        scope: u32,
        way: &str,
        name: &str,
    ) -> rusqlite::Result<Option<(File, i64)>> {
        self.receivers.members.reads.start(file);
        let object = self.receivers.java_object(file, scope, way)?;
        let Some(ObjectKind::Instance(class) | ObjectKind::Class(class)) =
            object.map(|object| object.kind)
        else {
            return Ok(None);
        };
        Ok(match self.receivers.java_method(class, name, None)? {
            Method::One { id, owner } => Some((owner.file, id)),
            _ => None,
        })
    }

    fn java_constructor(&mut self, call: &JavaCall) -> rusqlite::Result<Answer> {
        let receivers = &mut self.receivers;
        let found =
            self.index.java_type(call.file, call.scope, call.callee, receivers.members.texts);
        let Found::Type(id) = found else {
            let kind = matches!(found, Found::Outside).then_some("library");
            return Ok(Answer { kind, ..UNKNOWN });
        };
        let typ = self.index.java.get(id);
        let owner = Owner { file: typ.file, scope: typ.body };
        let all = receivers.members.java_members(owner, typ.name)?;
        let mut fitting = all.iter().filter(|member| member.fits(Some(call.args)));
        Ok(match (fitting.next(), fitting.next()) {
            (Some(only), None) => Answer::found(call.file, only.id, typ.file, None),
            (Some(_), Some(_)) => Answer { receiver: Some(typ.symbol), ..UNKNOWN },
            // Nobody has written one.
            (None, _) if all.iter().all(|member| !member.is_method) => {
                Answer::found(call.file, typ.symbol, typ.file, None)
            }
            (None, _) => UNKNOWN,
        })
    }
}

impl Receivers<'_> {
    fn java_object(&mut self, file: File, scope: u32, way: &str) -> Result<Object> {
        self.object_behind(way, Place::in_scope(file, scope))
    }

    /// An object of a type, by the name that a file has for it.
    pub(super) fn java_instance(&mut self, name: Name, place: &Place) -> Option<Object> {
        let scope = place.scope.unwrap_or_default();
        let texts = &*self.members.texts;
        match self.index.java_type(place.file, scope, texts.name_text(name), texts) {
            Found::Type(id) => Some(ObjectKind::Instance(self.java_class(id)).into()),
            Found::Outside => Some(outside(texts.name_text(name))),
            Found::Several => None,
        }
    }

    fn java_class(&mut self, id: TypeId) -> Class {
        let typ = self.index.java.get(id);
        self.members.reads.add(typ.file);
        Class::new(Owner { file: typ.file, scope: typ.body }, typ.symbol)
    }

    /// The types around a place, the innermost first.
    fn java_around(&self, file: File, scope: u32) -> Vec<TypeId> {
        let innermost = self.index.java_type_around(file, scope);
        std::iter::successors(innermost, |&id| self.index.java.get(id).outer).collect()
    }

    /// What a way begins with: `this`, `open(2)`, a field or a type.
    pub(super) fn java_variable(&mut self, name: Name, place: &Place) -> Result<Object> {
        let (file, scope) = (place.file, place.scope.unwrap_or_default());
        let text = self.members.texts.name_text(name).to_owned();
        let around = self.java_around(file, scope);
        if let "this" | "super" = &*text {
            let Some(&own) = around.first() else { return Ok(None) };
            let class = Class { only_inherited: text == "super", ..self.java_class(own) };
            return Ok(Some(ObjectKind::Instance(class).into()));
        }
        if let Some((method, args)) = method_of(&text) {
            let (found, _) = self.java_method_around(file, scope, method, Some(args))?;
            return self.java_result(&found);
        }
        for id in around {
            let class = self.java_class(id);
            if let Some((file, field)) = self.java_field(class.owner, name)? {
                return self.java_value(file, field);
            }
        }
        let (owners, _) = self.index.java.imported_owners(file, name);
        for id in owners {
            let class = self.java_class(id);
            if let Some((file, field)) = self.java_field(class.owner, name)? {
                return self.java_value(file, field);
            }
        }
        if !text.starts_with(char::is_uppercase) {
            return Ok(None);
        }
        Ok(self.java_instance(name, place).map(|object| match object.kind {
            ObjectKind::Instance(class) => ObjectKind::Class(class).into(),
            _ => object,
        }))
    }

    /// `.repo`, `.open(2)`, `.this` or `.Entry` of a type or an object.
    pub(super) fn java_property(&mut self, class: Class, name: Name) -> Result<Object> {
        let text = self.members.texts.name_text(name).to_owned();
        if let Some((method, args)) = method_of(&text) {
            let found = self.java_method(class, method, Some(args))?;
            return self.java_result(&found);
        }
        if text == "this" {
            return Ok(Some(ObjectKind::Instance(class).into()));
        }
        if let Some((file, field)) = self.java_field(class.owner, name)? {
            return self.java_value(file, field);
        }
        let inner = self.index.java.of_body(class.owner.file, class.owner.scope);
        let texts = &*self.members.texts;
        let inner = inner.and_then(|outer| self.index.java.member_type(outer, &text, texts));
        Ok(inner.map(|inner| ObjectKind::Class(self.java_class(inner)).into()))
    }

    /// `.trim(0)` of a text. What `mock(Store.class)` gives can be of the project.
    pub(super) fn java_property_outside(&self, is_plain: bool, name: Name) -> Option<Object> {
        let text = self.members.texts.name_text(name);
        let is_method = method_of(text).is_some();
        let gives_plain =
            is_plain && method_of(text).is_some_and(|(method, _)| !NOT_PLAIN.contains(&method));
        (!is_method || gives_plain).then(|| ObjectKind::Outside { is_plain: gives_plain }.into())
    }

    fn java_result(&mut self, found: &Method) -> Result<Object> {
        match *found {
            Method::One { id, owner } => self.java_value(owner.file, id),
            // `toString()`, or one that gives anything.
            // All of them can give the same: `append(…)` of a builder.
            Method::Several { ref ids, owner } => {
                let mut given: Option<Object> = None;
                for &id in ids {
                    let Some(object) = self.java_value(owner.file, id)? else { return Ok(None) };
                    if given.as_ref().is_some_and(|given| !given.is_same_as(&object)) {
                        return Ok(None);
                    }
                    given = Some(object);
                }
                Ok(given)
            }
            Method::Open | Method::Outside { .. } | Method::Nothing => Ok(None),
        }
    }

    fn java_symbol(&self, owner: Owner) -> Option<i64> {
        let id = self.index.java.of_body(owner.file, owner.scope)?;
        Some(self.index.java.get(id).symbol)
    }

    /// What a field holds, or what a method gives.
    fn java_value(&mut self, file: File, id: i64) -> Result<Object> {
        match self.members.typed(file, id)? {
            Some(typed) => self.type_of(typed, None, None),
            None => Ok(None),
        }
    }

    /// Of the type itself or of the nearest base that has it.
    fn java_field(&mut self, owner: Owner, name: Name) -> Result<(File, i64)> {
        let mut waiting = vec![owner];
        let mut seen = FxHashSet::default();
        while let Some(owner) = waiting.pop() {
            if !seen.insert(owner) {
                continue;
            }
            let members = self.members.java_members(owner, name)?;
            if let Some(field) = members.iter().find(|member| !member.is_method) {
                return Ok(Some((owner.file, field.id)));
            }
            waiting.extend(self.members.java_bases(owner)?.known.into_iter().rev());
        }
        Ok(None)
    }

    fn java_method(
        &mut self,
        class: Class,
        name: &str,
        args: Option<u32>,
    ) -> rusqlite::Result<Method> {
        let is_of_object = OF_OBJECT.contains(&name);
        let name = self.members.texts.name(name);
        let mut seen = FxHashSet::default();
        let found = self.java_method_in(class, name, args, &mut seen)?;
        Ok(if is_of_object && matches!(found, Method::Nothing) {
            Method::Outside { in_class: true }
        } else {
            found
        })
    }

    fn java_method_in(
        &mut self,
        Class { owner, only_inherited, .. }: Class,
        name: Name,
        args: Option<u32>,
        seen: &mut FxHashSet<Owner>,
    ) -> rusqlite::Result<Method> {
        if !seen.insert(owner) {
            return Ok(Method::Nothing);
        }
        if !only_inherited {
            let members = self.members.java_members(owner, name)?;
            let fitting: Vec<_> = members.iter().filter(|member| member.fits(args)).collect();
            if !fitting.is_empty() && self.has_other_above(owner, name, args, &fitting)? {
                return Ok(Method::Open);
            }
            match fitting[..] {
                [only] => return Ok(Method::One { id: only.id, owner }),
                [_, _, ..] => {
                    let ids = fitting.iter().map(|member| member.id).collect();
                    return Ok(Method::Several { ids, owner });
                }
                // `path()` of a `record File(Path path)`
                [] if args == Some(0) && self.members.is_record(owner)? => {
                    if let Some(field) = members.iter().find(|member| !member.is_method) {
                        return Ok(Method::One { id: field.id, owner });
                    }
                }
                [] => {}
            }
        }
        let bases = self.members.java_bases(owner)?;
        let (mut has_outside, mut in_class) = (bases.has_outside, bases.is_class_outside);
        let mut best: Option<(Method, Owner)> = None;
        for owner in bases.known {
            let base = Class { owner, id: None, only_inherited: false };
            let found = self.java_method_in(base, name, args, seen)?;
            let declared_by = match &found {
                Method::Outside { in_class: is_in_class } => {
                    has_outside = true;
                    in_class |= is_in_class;
                    continue;
                }
                Method::Nothing => continue,
                Method::Open => return Ok(found),
                Method::One { owner, .. } | Method::Several { owner, .. } => *owner,
            };
            if !self.members.is_interface(declared_by)? {
                return Ok(found);
            }
            // `interface Graph extends Base` says it again, and so it counts.
            let is_nearer = match &best {
                Some((_, known)) => self.is_below(declared_by, *known)?,
                None => true,
            };
            if is_nearer {
                best = Some((found, declared_by));
            }
        }
        Ok(match best {
            Some(_) if in_class => Method::Open,
            Some((found, _)) => found,
            None if has_outside => Method::Outside { in_class },
            None => Method::Nothing,
        })
    }

    fn is_below(&mut self, owner: Owner, base: Owner) -> rusqlite::Result<bool> {
        let mut seen = FxHashSet::default();
        let mut waiting = vec![owner];
        while let Some(one) = waiting.pop() {
            if one == base {
                return Ok(true);
            }
            if seen.insert(one) {
                waiting.extend(self.members.java_bases(one)?.known);
            }
        }
        Ok(false)
    }

    /// Whether a base has a method with the same name for so many arguments that none of
    /// these replaces.
    fn has_other_above(
        &mut self,
        owner: Owner,
        name: Name,
        args: Option<u32>,
        own: &[&JavaMember],
    ) -> rusqlite::Result<bool> {
        let text = self.members.texts.name_text(name);
        // `extends TestCase`, which has each of them for many types.
        let is_of_junit = text.starts_with("assert") || text == "fail";
        let mut seen = FxHashSet::default();
        let mut waiting = vec![owner];
        while let Some(one) = waiting.pop() {
            if !seen.insert(one) {
                continue;
            }
            if one != owner {
                let members = self.members.java_members(one, name)?;
                let is_other = |member: &JavaMember| !own.iter().any(|own| own.overrides(member));
                if members.iter().any(|member| member.fits(args) && is_other(member)) {
                    return Ok(true);
                }
            }
            let bases = self.members.java_bases(one)?;
            if is_of_junit && bases.is_class_outside {
                return Ok(true);
            }
            waiting.extend(bases.known);
        }
        Ok(false)
    }

    /// `run()`: of the innermost type that has one, or of an import. With that type.
    fn java_method_around(
        &mut self,
        file: File,
        scope: u32,
        name: &str,
        args: Option<u32>,
    ) -> rusqlite::Result<(Method, Option<i64>)> {
        let mut is_outside = false;
        for id in self.java_around(file, scope) {
            let class = self.java_class(id);
            match self.java_method(class, name, args)? {
                Method::Outside { .. } => is_outside = true,
                Method::Nothing => {}
                found => return Ok((found, class.id)),
            }
        }
        let known = self.members.texts.name(name);
        let (owners, has_outside) = self.index.java.imported_owners(file, known);
        let mut imported = None;
        for id in owners {
            let class = self.java_class(id);
            match self.java_method(class, name, args)? {
                Method::Outside { .. } | Method::Nothing => {}
                // `import static` of `Maps.remove` and of `Lists.remove`
                _ if imported.is_some() => return Ok((Method::Open, None)),
                found => imported = Some((found, class.id)),
            }
        }
        is_outside |= has_outside;
        Ok(imported.unwrap_or_else(|| {
            let found =
                if is_outside { Method::Outside { in_class: false } } else { Method::Nothing };
            (found, None)
        }))
    }
}

fn outside(name: &str) -> Object {
    ObjectKind::Outside { is_plain: PLAIN.contains(&name) }.into()
}

#[cfg(test)]
mod tests {
    use super::Params;

    #[test]
    fn a_signature_says_how_many_arguments_fit() {
        let types = |types: &[&str]| types.iter().map(|typ| (*typ).to_owned()).collect::<Vec<_>>();
        for (signature, expected) in [
            ("void send()", Some((types(&[]), false))),
            ("void send( )", Some((types(&[]), false))),
            ("void send(final String a)", Some((types(&["String"]), false))),
            ("int of(Map<String, Integer> all, int b[])", Some((types(&["Map", "int[]"]), false))),
            ("<T extends A & B> T of(@Max(3) int a, T... b)", Some((types(&["int", "T[]"]), true))),
            ("Pair", None),
        ] {
            let found = Params::of(signature).map(|params| (params.types, params.has_rest));
            assert_eq!(found, expected, "{signature}");
        }
    }
}
