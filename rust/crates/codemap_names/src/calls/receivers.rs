use std::rc::Rc;

use rusqlite::{Connection, Statement};
use rustc_hash::{FxHashMap, FxHashSet};

use super::class_members::{ClassMembers, Member, MemberName, Owner, Typed};
use super::keys::KNOWN_KEY;
use super::value_types::{Root, Span, Step, TypeId, ValueType};
use crate::index::{Binding, Index, Kind, Need, Site, Space, Symbol};
use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

/// Finds the object that a method is called on, and the method.
pub(super) struct Receivers<'a> {
    index: &'a Index,
    pub(super) members: ClassMembers<'a>,
    /// Where a file loads a module with `require("…")` or `import("…")`.
    loaded_modules: FxHashMap<(File, Name), File>,
    known_key: Statement<'a>,
    /// What the first reader saw: one that comes over an overload sees nothing.
    types: FxHashMap<i64, Option<TypeId>>,
    being_followed: FxHashSet<i64>,
}

/// A call `….name()` or `…[key]()`.
pub(super) struct MemberCall<'a> {
    pub(super) id: i64,
    pub(super) file: File,
    pub(super) scope: Option<u32>,
    pub(super) callee: &'a str,
    pub(super) columns: i64,
    /// The class that `this` belongs to there.
    pub(super) this_class: Option<u32>,
    pub(super) this_is_static: bool,
    pub(super) receiver_type: Option<&'a str>,
}

#[derive(Clone, Copy)]
pub(super) struct Target {
    pub(super) id: i64,
    pub(super) file: File,
    /// The class of the receiver.
    pub(super) receiver: Option<i64>,
}

#[derive(Clone)]
struct Object {
    kind: ObjectKind,
    /// Properties that are taken away, as in `Omit<T, "name">`.
    without: Vec<Name>,
}

#[derive(Clone)]
enum ObjectKind {
    Instance(Class),
    Class(Class),
    Function { symbol: Typed, this: Option<Rc<Object>> },
    Literal { properties: Span, place: Rc<Place> },
    Module(File),
    Promise(Rc<Object>),
}

#[derive(Clone, Copy)]
struct Class {
    owner: Owner,
    /// Missing for `this`, where only the scope is known.
    id: Option<i64>,
    /// `super`
    only_inherited: bool,
}

/// Where a type was written, and what `this` and the first argument are there.
#[derive(Clone)]
struct Place {
    file: File,
    scope: Option<u32>,
    this: Option<Rc<Object>>,
    argument: Option<(TypeId, Rc<Self>)>,
}

impl From<ObjectKind> for Object {
    fn from(kind: ObjectKind) -> Self {
        Self { kind, without: Vec::new() }
    }
}

type Result<T> = rusqlite::Result<Option<T>>;

// In the order of the file, so that the last one of a source wins.
const LOADED_MODULES: &str = "
    SELECT file_path, source_text, resolved_path FROM dynamic_imports
    WHERE source_kind = 'literal' AND source_text IS NOT NULL AND resolved_path IS NOT NULL
    ORDER BY file_path, line_start, id";

impl<'a> Receivers<'a> {
    pub(super) fn new(
        db: &'a Connection,
        index: &'a Index,
        texts: &'a mut Texts,
    ) -> rusqlite::Result<Self> {
        let mut loaded_modules = FxHashMap::default();
        let mut statement = db.prepare(LOADED_MODULES)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            loaded_modules.insert((row.file(0, texts)?, row.name(1, texts)?), row.file(2, texts)?);
        }
        Ok(Self {
            index,
            members: ClassMembers::new(db, index, texts)?,
            loaded_modules,
            known_key: db.prepare(&format!("SELECT {KNOWN_KEY} FROM calls c WHERE c.id = ?"))?,
            types: FxHashMap::default(),
            being_followed: FxHashSet::default(),
        })
    }

    /// The function behind `….name()`.
    pub(super) fn method(&mut self, call: &MemberCall) -> Result<Target> {
        self.members.reads.start(call.file);
        let Some(receiver) = self.receiver_of(call)? else { return Ok(None) };
        let name = call.callee.rsplit('.').next().unwrap_or_default();
        let is_private = super::class_members::is_private_name(name, call.columns);
        let name = self.members.texts.name(name);
        let Some((id, file)) = self.function_in(&receiver, name, is_private)? else {
            return Ok(None);
        };
        Ok(Some(Target { id, file, receiver: self.class_id(&receiver)? }))
    }

    /// The function behind `…[key]()` if the key is known, and the object.
    pub(super) fn method_with_key(
        &mut self,
        call: &MemberCall,
    ) -> rusqlite::Result<(Option<Target>, Option<i64>)> {
        self.members.reads.start(call.file);
        let receiver = match call.receiver_type {
            Some(_) => self.receiver_of(call)?,
            None => None,
        };
        let key = self.key_of(call)?;
        let class = match &receiver {
            Some(receiver) => self.class_id(receiver)?,
            None => None,
        };
        let target = match (receiver, key) {
            (Some(receiver), Some(key)) => self
                .function_in(&receiver, key, false)?
                .map(|(id, file)| Target { id, file, receiver: class }),
            _ => None,
        };
        let object = class.or_else(|| self.variable_of(call).map(|variable| variable.id));
        Ok((target, object))
    }

    /// What `const name = require("…").name` stands for.
    pub(super) fn loaded_export(&mut self, variable: &Symbol) -> Result<&'a Symbol> {
        self.members.reads.start(variable.file);
        if !is_variable(variable.kind) || self.only_declaration(variable).is_none() {
            return Ok(None);
        }
        let Some(typed) = self.members.typed(variable.file, variable.id)? else {
            return Ok(None);
        };
        let Some(ValueType::Path(Root::Import(source), steps)) = self.written_type(typed) else {
            return Ok(None);
        };
        if steps.len() != 1 {
            return Ok(None);
        }
        let Step::Property(name) = self.members.value_types.step(steps.range().start) else {
            return Ok(None);
        };
        let module = self.loaded_modules.get(&(variable.file, source)).copied();
        Ok(module.and_then(|module| self.export_of(module, name)))
    }

    fn receiver_of(&mut self, call: &MemberCall) -> Result<Object> {
        let place =
            |this| Rc::new(Place { file: call.file, scope: call.scope, this, argument: None });
        if let Some(json) = call.receiver_type {
            let ClassMembers { value_types, texts, .. } = &mut self.members;
            return match value_types.parse(json, texts) {
                Ok(id) => self.evaluate(id, &place(None)),
                // Nested deeper than any code that people write.
                Err(_) => Ok(None),
            };
        }
        let mut names = call.callee.split('.');
        names.next_back();
        let root = self.members.texts.name(names.next().unwrap_or_default());
        let this = call.this_class.map(|scope| {
            let class = Class {
                owner: Owner { file: call.file, scope },
                id: None,
                only_inherited: root == Name::SUPER,
            };
            let kind = if call.this_is_static {
                ObjectKind::Class(class)
            } else {
                ObjectKind::Instance(class)
            };
            Rc::new(Object::from(kind))
        });
        let root = if root == Name::SUPER { Name::THIS } else { root };
        let mut object = self.variable(root, &place(this))?;
        for name in names {
            let Some(outer) = object else { return Ok(None) };
            let name = self.members.texts.name(name);
            object = self.property_of(&outer, name)?;
        }
        Ok(object)
    }

    fn evaluate(&mut self, id: TypeId, place: &Rc<Place>) -> Result<Object> {
        match self.members.value_types.get(id) {
            ValueType::Named(name) => self.instance_of(name, place),
            ValueType::Object(properties) => {
                Ok(Some(ObjectKind::Literal { properties, place: Rc::clone(place) }.into()))
            }
            ValueType::Path(root, steps) => {
                let mut object = self.root(root, place)?;
                for step in steps.range() {
                    let Some(before) = object else { return Ok(None) };
                    let step = self.members.value_types.step(step);
                    object = self.follow(before, step, place)?;
                }
                Ok(object)
            }
        }
    }

    fn root(&mut self, root: Root, place: &Rc<Place>) -> Result<Object> {
        match root {
            Root::Variable(name) => self.variable(name, place),
            Root::Type(id, without) => {
                let Some(mut object) = self.evaluate(id, place)? else { return Ok(None) };
                object.without.extend_from_slice(self.members.value_types.names(without));
                Ok(Some(object))
            }
            Root::Import(source) => {
                let module = self.loaded_modules.get(&(place.file, source));
                Ok(module.map(|&module| ObjectKind::Module(module).into()))
            }
            Root::This { class_scope, is_static } => {
                let owner = Owner { file: place.file, scope: class_scope };
                let class = Class { owner, id: None, only_inherited: false };
                let kind =
                    if is_static { ObjectKind::Class(class) } else { ObjectKind::Instance(class) };
                Ok(Some(kind.into()))
            }
            Root::Argument(types) => {
                if !self.are_constructors(types, place)? {
                    return Ok(None);
                }
                match &place.argument {
                    Some((argument, outer)) => self.evaluate(*argument, outer),
                    None => Ok(None),
                }
            }
            Root::Constructs(_) | Root::Unknown => Ok(None),
        }
    }

    fn variable(&mut self, name: Name, place: &Place) -> Result<Object> {
        if name == Name::THIS {
            return Ok(place.this.as_deref().cloned());
        }
        if let Some(module) = self.imported_module(name, place) {
            return Ok(Some(ObjectKind::Module(module).into()));
        }
        match self.declaration(name, place, Space::Value) {
            Some(symbol) => self.value_of(symbol),
            None => Ok(None),
        }
    }

    /// `import * as name`, or `import name = require("…")`.
    fn imported_module(&self, name: Name, place: &Place) -> Option<File> {
        let import = self.index.imports.named(place.file, name)?;
        let target = self.index.imports.target_of(place.file, import)?;
        if import.imported != Name::STAR {
            return None;
        }
        let binding = self.index.resolve(Site::new(place.file, name, place.scope, Space::Value));
        matches!(binding, Binding::Imported(_) | Binding::Outside).then_some(target)
    }

    fn declaration(&mut self, name: Name, place: &Place, space: Space) -> Option<&'a Symbol> {
        self.members.reads.add_name(self.index, place.file, name);
        self.index.resolve(Site::new(place.file, name, place.scope, space)).symbol()
    }

    fn export_of(&mut self, module: File, name: Name) -> Option<&'a Symbol> {
        self.members.reads.add(module);
        let symbol = self.index.exported(module, name, Need::Value)?.symbol()?;
        self.members.reads.add(symbol.file);
        Some(symbol)
    }

    /// Blocks have no scope of their own, so a second `const s` hides which one
    /// is meant.
    fn only_declaration(&self, symbol: &Symbol) -> Option<&'a Symbol> {
        let mut declarations =
            self.index.symbols.named(symbol.file, symbol.name).iter().filter(|other| {
                other.scope == symbol.scope
                    && (is_variable(other.kind)
                        || matches!(other.kind, Kind::Function | Kind::Class))
            });
        let only = declarations.next()?;
        declarations.next().is_none().then_some(only)
    }

    fn value_of(&mut self, found: &Symbol) -> Result<Object> {
        let Some(symbol) = self.only_declaration(found) else { return Ok(None) };
        let &Symbol { id, file, name, scope, kind, .. } = symbol;
        if kind == Kind::Class {
            let owner = self.members.owner_of(file, id)?;
            return Ok(owner.map(|owner| ObjectKind::Class(Class::new(owner, id)).into()));
        }
        let typed = self.members.typed(file, id)?;
        if kind == Kind::Function {
            let symbol = typed.unwrap_or(Typed { id, file, scope, value_type: None });
            return Ok(Some(ObjectKind::Function { symbol, this: None }.into()));
        }
        if !is_variable(kind) {
            return Ok(None);
        }
        if let Some(typed) = typed {
            return self.type_of(typed, None, None);
        }
        // `const Name = class { … }`
        let owner = self.members.owner_named(file, name, scope)?;
        Ok(owner.map(|(owner, id)| ObjectKind::Class(Class::new(owner, id)).into()))
    }

    fn instance_of(&mut self, type_name: Name, place: &Place) -> Result<Object> {
        let Some(symbol) = self.declaration(type_name, place, Space::Type) else {
            return Ok(None);
        };
        let &Symbol { id, file, name, scope, kind, .. } = symbol;
        let owner = match kind {
            Kind::Type => {
                return match self.members.typed(file, id)? {
                    Some(alias) => self.type_of(alias, None, None),
                    None => Ok(None),
                };
            }
            Kind::Class | Kind::Interface => {
                self.members.owner_of(file, id)?.map(|owner| (owner, id))
            }
            _ => self.members.owner_named(file, name, scope)?,
        };
        Ok(owner.map(|(owner, id)| ObjectKind::Instance(Class::new(owner, id)).into()))
    }

    fn written_type(&mut self, symbol: Typed) -> Option<ValueType> {
        let id = *self.types.entry(symbol.id).or_insert(symbol.value_type);
        id.map(|id| self.members.value_types.get(id))
    }

    fn type_of(
        &mut self,
        symbol: Typed,
        this: Option<Rc<Object>>,
        argument: Option<(TypeId, Rc<Place>)>,
    ) -> Result<Object> {
        let Some(id) = *self.types.entry(symbol.id).or_insert(symbol.value_type) else {
            return Ok(None);
        };
        if !self.being_followed.insert(symbol.id) {
            return Ok(None);
        }
        let place = Place { file: symbol.file, scope: Some(symbol.scope), this, argument };
        let object = self.evaluate(id, &Rc::new(place));
        self.being_followed.remove(&symbol.id);
        object
    }

    fn are_constructors(&mut self, types: Span, place: &Place) -> rusqlite::Result<bool> {
        for index in types.range() {
            let name = self.members.value_types.name(index);
            let Some(symbol) = self.declaration(name, place, Space::Type) else {
                return Ok(false);
            };
            let Some(typed) = self.members.typed(symbol.file, symbol.id)? else {
                return Ok(false);
            };
            let Some(ValueType::Path(Root::Constructs(types), _)) = self.written_type(typed) else {
                return Ok(false);
            };
            if !self.being_followed.insert(typed.id) {
                return Ok(false);
            }
            let place =
                Place { file: typed.file, scope: Some(typed.scope), this: None, argument: None };
            let is_constructor = self.are_constructors(types, &place);
            self.being_followed.remove(&typed.id);
            if !is_constructor? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn follow(&mut self, object: Object, step: Step, place: &Rc<Place>) -> Result<Object> {
        match step {
            Step::Property(name) => self.property_of(&object, name),
            Step::Await => match object.kind {
                ObjectKind::Promise(settled) => Ok(Some(Rc::unwrap_or_clone(settled))),
                _ if self.has_then(&object)? => Ok(None),
                _ => Ok(Some(object)),
            },
            Step::Promise => Ok(Some(match object.kind {
                ObjectKind::Promise(_) => object,
                _ => ObjectKind::Promise(Rc::new(object)).into(),
            })),
            Step::New => Ok(match object.kind {
                ObjectKind::Class(class) => {
                    Some(Object { kind: ObjectKind::Instance(class), ..object })
                }
                _ => None,
            }),
            Step::Call(argument) => match object.kind {
                ObjectKind::Function { symbol, this } => {
                    let argument = argument.map(|argument| (argument, Rc::clone(place)));
                    self.type_of(symbol, this, argument)
                }
                _ => Ok(None),
            },
        }
    }

    /// `await` calls a `then` of its own, whatever that returns.
    fn has_then(&mut self, object: &Object) -> rusqlite::Result<bool> {
        if object.without.contains(&Name::THEN) {
            return Ok(true);
        }
        Ok(match &object.kind {
            ObjectKind::Literal { properties, .. } => {
                self.members.value_types.property(*properties, Name::THEN).is_some()
            }
            ObjectKind::Instance(_) | ObjectKind::Class(_) => {
                self.member_of(&object.kind, Name::THEN, false)?.is_some()
            }
            _ => false,
        })
    }

    fn member_of(&mut self, kind: &ObjectKind, name: Name, is_private: bool) -> Result<Member> {
        let (class, is_static) = match kind {
            ObjectKind::Instance(class) => (class, false),
            ObjectKind::Class(class) => (class, true),
            _ => return Ok(None),
        };
        let name = MemberName { name, is_private, is_static };
        if class.only_inherited {
            self.members.find_above(class.owner, name)
        } else {
            self.members.find(class.owner, name)
        }
    }

    fn property_of(&mut self, object: &Object, name: Name) -> Result<Object> {
        if object.without.contains(&name) {
            return Ok(None);
        }
        match &object.kind {
            &ObjectKind::Instance(class) | &ObjectKind::Class(class) => {
                let without_mark = self.members.texts.name_text(name).strip_prefix('#');
                let private_name = without_mark.map(ToOwned::to_owned);
                let is_private = private_name.is_some();
                let name = private_name.map_or(name, |name| self.members.texts.name(&name));
                let Some(member) = self.member_of(&object.kind, name, is_private)? else {
                    return Ok(None);
                };
                let class = Class { only_inherited: false, ..class };
                let this = Rc::new(Object::from(match object.kind {
                    ObjectKind::Instance(_) => ObjectKind::Instance(class),
                    _ => ObjectKind::Class(class),
                }));
                if member.is_method {
                    let function = ObjectKind::Function { symbol: member.typed, this: Some(this) };
                    return Ok(Some(function.into()));
                }
                self.type_of(member.typed, Some(this), None)
            }
            &ObjectKind::Module(module) => match self.export_of(module, name) {
                Some(symbol) => self.value_of(symbol),
                None => Ok(None),
            },
            ObjectKind::Literal { properties, place } => {
                match self.members.value_types.property(*properties, name) {
                    Some(id) => self.evaluate(id, place),
                    None => Ok(None),
                }
            }
            ObjectKind::Function { .. } | ObjectKind::Promise(_) => Ok(None),
        }
    }

    /// The symbol that a call of `name` runs.
    fn function_in(
        &mut self,
        object: &Object,
        name: Name,
        is_private: bool,
    ) -> Result<(i64, File)> {
        if object.without.contains(&name) {
            return Ok(None);
        }
        match object.kind {
            ObjectKind::Instance(_) | ObjectKind::Class(_) => {
                let member = self.member_of(&object.kind, name, is_private)?;
                Ok(member.map(|member| (member.typed.id, member.typed.file)))
            }
            ObjectKind::Module(module) => {
                Ok(self.export_of(module, name).map(|symbol| (symbol.id, symbol.file)))
            }
            _ => Ok(match self.property_of(object, name)?.map(|value| value.kind) {
                Some(ObjectKind::Function { symbol, .. }) => Some((symbol.id, symbol.file)),
                Some(ObjectKind::Class(class)) => class.id.map(|id| (id, class.owner.file)),
                _ => None,
            }),
        }
    }

    fn class_id(&mut self, object: &Object) -> Result<i64> {
        match object.kind {
            ObjectKind::Instance(class) | ObjectKind::Class(class) => {
                self.members.symbol_of(class.owner)
            }
            _ => Ok(None),
        }
    }

    fn key_of(&mut self, call: &MemberCall) -> Result<Name> {
        let written = call.callee.split_once('[').map_or(call.callee, |(_, written)| written);
        let written = written.strip_suffix(']').unwrap_or(written);
        let root = self.members.texts.name(written.split('.').next().unwrap_or_default());
        self.members.reads.add_name(self.index, call.file, root);
        let mut rows = self.known_key.query([call.id])?;
        let Some(row) = rows.next()? else { return Ok(None) };
        let key = super::keys::text_of(row.get_ref(0)?);
        Ok(key.map(|key| self.members.texts.name(&key)))
    }

    /// The variable `object` in `object[key]()`.
    fn variable_of(&mut self, call: &MemberCall) -> Option<&'a Symbol> {
        let json = call.receiver_type?;
        let ClassMembers { value_types, texts, .. } = &mut self.members;
        let id = value_types.parse(json, texts).ok()?;
        let ValueType::Path(Root::Variable(name), steps) = value_types.get(id) else {
            return None;
        };
        if steps.len() != 0 {
            return None;
        }
        let place = Place { file: call.file, scope: call.scope, this: None, argument: None };
        self.declaration(name, &place, Space::Value)
    }
}

impl Class {
    fn new(owner: Owner, id: i64) -> Self {
        Self { owner, id: Some(id), only_inherited: false }
    }
}

fn is_variable(kind: Kind) -> bool {
    matches!(kind, Kind::Const | Kind::Let | Kind::Var | Kind::Param)
}
