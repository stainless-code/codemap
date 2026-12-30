use std::ops::Range;

use codemap_text::count;
use serde_json::{Map, Value};

use crate::texts::{Name, Texts};

/// What the parser wrote about a value, see `src/value-type.ts`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum ValueType {
    /// An instance of the type with this name.
    Named(Name),
    /// A root, then what happens to it: `api.load().items`.
    Path(Root, Span),
    /// An object with these properties.
    Object(Span),
}

/// A part of `ValueTypes::steps` or `ValueTypes::properties`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) struct Span {
    start: u32,
    end: u32,
}

impl Span {
    pub(super) fn len(self) -> usize {
        self.range().len()
    }

    pub(super) fn range(self) -> Range<usize> {
        self.start as usize..self.end as usize
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) struct TypeId(u32);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Root {
    Variable(Name),
    /// A value of another type, without the properties in the span.
    Type(TypeId, Span),
    /// `require("x")` or `await import("x")`
    Import(Name),
    This {
        class_scope: u32,
        is_static: bool,
    },
    /// The first argument of the call, if all of these types are constructors.
    Argument(Span),
    /// The type of a constructor: `new () => T`.
    Constructs(Span),
    Unknown,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Step {
    Property(Name),
    Call(Option<TypeId>),
    New,
    Await,
    Promise,
}

/// All of them side by side, so that a value can point into its type.
#[derive(Default)]
pub(super) struct ValueTypes {
    types: Vec<ValueType>,
    steps: Vec<Step>,
    properties: Vec<(Name, TypeId)>,
    names: Vec<Name>,
}

impl ValueTypes {
    pub(super) fn parse(&mut self, json: &str, texts: &mut Texts) -> serde_json::Result<TypeId> {
        Ok(self.read(&serde_json::from_str(json)?, texts))
    }

    pub(super) fn get(&self, id: TypeId) -> ValueType {
        self.types[id.0 as usize]
    }

    pub(super) fn step(&self, index: usize) -> Step {
        self.steps[index]
    }

    pub(super) fn names(&self, span: Span) -> &[Name] {
        &self.names[span.range()]
    }

    pub(super) fn name(&self, index: usize) -> Name {
        self.names[index]
    }

    pub(super) fn property(&self, object: Span, name: Name) -> Option<TypeId> {
        let properties = &self.properties[object.range()];
        properties.iter().find(|&&(own, _)| own == name).map(|&(_, id)| id)
    }

    fn read(&mut self, value: &Value, texts: &mut Texts) -> TypeId {
        let value_type = match value {
            Value::String(name) => ValueType::Named(texts.name(name)),
            Value::Array(path) => self.read_path(path, texts),
            Value::Object(properties) => {
                let properties: Vec<_> = properties
                    .iter()
                    .map(|(name, value)| (texts.name(name), self.read(value, texts)))
                    .collect();
                ValueType::Object(append(&mut self.properties, properties))
            }
            Value::Null | Value::Bool(_) | Value::Number(_) => {
                ValueType::Path(Root::Unknown, append(&mut self.steps, []))
            }
        };
        let id = TypeId(count(self.types.len()));
        self.types.push(value_type);
        id
    }

    fn read_path(&mut self, path: &[Value], texts: &mut Texts) -> ValueType {
        let root = match path.first() {
            Some(Value::String(name)) => Root::Variable(texts.name(name)),
            Some(Value::Object(root)) => self.read_root(root, texts),
            _ => Root::Unknown,
        };
        let steps: Vec<_> = path
            .iter()
            .skip(1)
            .map(|step| match step.as_str() {
                Some("new") => Step::New,
                Some("await") => Step::Await,
                Some("promise") => Step::Promise,
                Some(property) => {
                    Step::Property(texts.name(property.strip_prefix('.').unwrap_or(property)))
                }
                None => Step::Call(step.get(0).map(|argument| self.read(argument, texts))),
            })
            .collect();
        ValueType::Path(root, append(&mut self.steps, steps))
    }

    fn read_root(&mut self, root: &Map<String, Value>, texts: &mut Texts) -> Root {
        if let Some(value) = root.get("type") {
            let id = self.read(value, texts);
            return Root::Type(id, self.read_names(root.get("without"), texts));
        }
        if let Some(source) = root.get("import").and_then(Value::as_str) {
            return Root::Import(texts.name(source));
        }
        let class_scope = root.get("this").and_then(Value::as_u64);
        if let Some(class_scope) = class_scope.and_then(|scope| u32::try_from(scope).ok()) {
            return Root::This { class_scope, is_static: root.contains_key("isStatic") };
        }
        if root.contains_key("argument") {
            return Root::Argument(self.read_names(root.get("argument"), texts));
        }
        if root.contains_key("constructs") {
            return Root::Constructs(self.read_names(root.get("constructs"), texts));
        }
        Root::Unknown
    }

    fn read_names(&mut self, names: Option<&Value>, texts: &mut Texts) -> Span {
        let names = names.and_then(Value::as_array).into_iter().flatten();
        append(&mut self.names, names.filter_map(Value::as_str).map(|name| texts.name(name)))
    }
}

fn append<T>(all: &mut Vec<T>, more: impl IntoIterator<Item = T>) -> Span {
    let start = count(all.len());
    all.extend(more);
    Span { start, end: count(all.len()) }
}
