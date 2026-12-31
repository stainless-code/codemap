use std::rc::Rc;

use rusqlite::{Connection, Statement};
use rustc_hash::FxHashSet;

use super::class_members::{ClassMembers, Member, MemberName, Owner, Typed};
use super::keys::KNOWN_KEY;
use super::value_types::{Root, Span, Step, TypeId, ValueType};
use crate::index::{Binding, Index, Kind, Need, Site, Space, Symbol, Thing};
use crate::texts::{File, Name, Texts};

/// Finds the object that a method is called on, and the method.
pub(super) struct Receivers<'a> {
    pub(super) index: &'a Index,
    pub(super) members: ClassMembers<'a>,
    known_key: Statement<'a>,
    being_followed: FxHashSet<i64>,
    /// How many properties of objects wait for the value of another one.
    open_properties: u32,
}

/// `const api = { save: api.save }` leads to itself, and has to end.
const MAX_OPEN_PROPERTIES: u32 = 64;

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

/// What a name stands for. Each language finds that in its own way, and from there on
/// the walk is the same.
#[derive(Clone, Copy)]
pub(super) enum Meaning<'a> {
    Symbol(&'a Symbol),
    Module(File),
}

impl<'a> Meaning<'a> {
    pub(super) const fn of(thing: Thing<'a>) -> Option<Self> {
        match thing {
            Thing::Symbol(symbol) => Some(Self::Symbol(symbol)),
            Thing::Module(module) => Some(Self::Module(module)),
            Thing::Outside(..) | Thing::Missing => None,
        }
    }
}

#[derive(Clone)]
pub(super) struct Object {
    pub(super) kind: ObjectKind,
    /// Properties that are taken away, as in `Omit<T, "name">`.
    without: Vec<Name>,
}

#[derive(Clone)]
pub(super) enum ObjectKind {
    Instance(Class),
    Class(Class),
    Function {
        symbol: Typed,
        this: Option<Rc<Object>>,
    },
    Literal {
        properties: Span,
        place: Rc<Place>,
    },
    Module(File),
    Promise(Rc<Object>),
    /// Of a library. A plain one gives nothing back that belongs to the project.
    Outside {
        is_plain: bool,
    },
}

#[derive(Clone, Copy)]
pub(super) struct Class {
    pub(super) owner: Owner,
    /// Missing for `this`, where only the scope is known.
    pub(super) id: Option<i64>,
    /// `super`
    pub(super) only_inherited: bool,
}

/// Where a type was written, and what `this` and the first argument are there.
#[derive(Clone)]
pub(super) struct Place {
    pub(super) file: File,
    pub(super) scope: Option<u32>,
    this: Option<Rc<Object>>,
    argument: Option<(TypeId, Rc<Self>)>,
}

impl Object {
    /// Whether both are objects of the same class.
    pub(super) const fn is_same_as(&self, other: &Self) -> bool {
        match (&self.kind, &other.kind) {
            (ObjectKind::Instance(own), ObjectKind::Instance(other)) => {
                matches!((own.id, other.id), (Some(own), Some(other)) if own == other)
            }
            _ => false,
        }
    }
}

impl From<ObjectKind> for Object {
    fn from(kind: ObjectKind) -> Self {
        Self { kind, without: Vec::new() }
    }
}

impl Place {
    pub(super) const fn in_scope(file: File, scope: u32) -> Self {
        Self { file, scope: Some(scope), this: None, argument: None }
    }
}

pub(super) type Result<T> = rusqlite::Result<Option<T>>;

impl<'a> Receivers<'a> {
    pub(super) fn new(
        db: &'a Connection,
        index: &'a Index,
        texts: &'a mut Texts,
    ) -> rusqlite::Result<Self> {
        Ok(Self {
            index,
            members: ClassMembers::new(db, index, texts)?,
            known_key: db.prepare(&format!("SELECT {KNOWN_KEY} FROM calls c WHERE c.id = ?"))?,
            being_followed: FxHashSet::default(),
            open_properties: 0,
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
        let module = self.index.imports.loaded_module(variable.file, source);
        Ok(module.and_then(|module| self.export_of(module, name)))
    }

    fn receiver_of(&mut self, call: &MemberCall) -> Result<Object> {
        let place =
            |this| Rc::new(Place { file: call.file, scope: call.scope, this, argument: None });
        if let Some(json) = call.receiver_type {
            return self.object_behind(json, Rc::unwrap_or_clone(place(None)));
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

    pub(super) fn object_behind(&mut self, json: &str, place: Place) -> Result<Object> {
        let ClassMembers { value_types, texts, .. } = &mut self.members;
        match value_types.parse(json, texts) {
            Ok(id) => self.evaluate(id, &Rc::new(place)),
            // Nested deeper than any code that people write.
            Err(_) => Ok(None),
        }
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
                let module = self.index.imports.loaded_module(place.file, source);
                Ok(module.map(|module| ObjectKind::Module(module).into()))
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
        if self.index.java.has(place.file) {
            return self.java_variable(name, place);
        }
        if name == Name::THIS {
            return Ok(place.this.as_deref().cloned());
        }
        let meaning = self.meaning(name, place, Space::Value);
        self.object_of(meaning)
    }

    fn object_of(&mut self, meaning: Option<Meaning>) -> Result<Object> {
        match meaning {
            Some(Meaning::Symbol(symbol)) => self.value_of(symbol),
            Some(Meaning::Module(module)) => Ok(Some(ObjectKind::Module(module).into())),
            None => Ok(None),
        }
    }

    fn meaning(&mut self, name: Name, place: &Place, space: Space) -> Option<Meaning<'a>> {
        if self.index.python.has(place.file) {
            // `Store`, or `store.Store`.
            let path = self.members.texts.name_text(name).to_owned();
            let scope = place.scope.unwrap_or_default();
            return Meaning::of(self.python_path(place.file, &path, scope)?);
        }
        if space == Space::Value
            && let Some(module) = self.imported_module(name, place)
        {
            return Some(Meaning::Module(module));
        }
        self.declaration(name, place, space).map(Meaning::Symbol)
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

    fn member_of_module(&mut self, module: File, name: Name) -> Option<Meaning<'a>> {
        if self.index.python.has(module) {
            self.members.reads.add(module);
            return Meaning::of(self.index.offered(module, name)?);
        }
        self.export_of(module, name).map(Meaning::Symbol)
    }

    fn export_of(&mut self, module: File, name: Name) -> Option<&'a Symbol> {
        self.members.reads.add(module);
        let symbol = self.index.exported(module, name, Need::Value)?.symbol()?;
        self.members.reads.add(symbol.file);
        Some(symbol)
    }

    /// Two `var s` can stand in one scope, and nobody knows which value counts.
    fn only_declaration(&self, symbol: &Symbol) -> Option<&'a Symbol> {
        let &Symbol { file, name, scope, .. } = symbol;
        let mut declarations =
            self.index.symbols.named_in(file, name, scope).iter().filter(|other| {
                other.scope == scope
                    && other.is_global() == symbol.is_global()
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
        if self.index.java.has(place.file) {
            return Ok(self.java_instance(type_name, place));
        }
        let Some(Meaning::Symbol(symbol)) = self.meaning(type_name, place, Space::Type) else {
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

    fn written_type(&self, symbol: Typed) -> Option<ValueType> {
        symbol.value_type.map(|id| self.members.value_types.get(id))
    }

    pub(super) fn type_of(
        &mut self,
        symbol: Typed,
        this: Option<Rc<Object>>,
        argument: Option<(TypeId, Rc<Place>)>,
    ) -> Result<Object> {
        let Some(id) = symbol.value_type else { return Ok(None) };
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
                // `Store()` in Python.
                ObjectKind::Class(class) if self.index.python.has(class.owner.file) => {
                    Ok(Some(ObjectKind::Instance(class).into()))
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
        // In Python, a class and its objects have the same methods.
        let is_static = is_static && !self.index.python.has(class.owner.file);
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
            &ObjectKind::Instance(class) | &ObjectKind::Class(class)
                if self.index.java.has(class.owner.file) =>
            {
                self.java_property(class, name)
            }
            &ObjectKind::Outside { is_plain } => Ok(self.java_property_outside(is_plain, name)),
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
            &ObjectKind::Module(module) => {
                let meaning = self.member_of_module(module, name);
                self.object_of(meaning)
            }
            ObjectKind::Literal { properties, place } => {
                let property = self.members.value_types.property(*properties, name);
                let Some(id) = property.filter(|_| self.open_properties < MAX_OPEN_PROPERTIES)
                else {
                    return Ok(None);
                };
                self.open_properties += 1;
                let value = self.evaluate(id, place);
                self.open_properties -= 1;
                value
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
                let is_python = |file| self.index.python.has(file);
                // There, a `run: Handler` holds a function that nobody knows.
                let member =
                    member.filter(|member| member.is_method || !is_python(member.typed.file));
                Ok(member.map(|member| (member.typed.id, member.typed.file)))
            }
            ObjectKind::Module(module) => {
                Ok(self.member_of_module(module, name).and_then(|meaning| match meaning {
                    Meaning::Symbol(symbol) => Some((symbol.id, symbol.file)),
                    Meaning::Module(_) => None,
                }))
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
    pub(super) const fn new(owner: Owner, id: i64) -> Self {
        Self { owner, id: Some(id), only_inherited: false }
    }
}

fn is_variable(kind: Kind) -> bool {
    matches!(kind, Kind::Const | Kind::Let | Kind::Var | Kind::Param)
}
