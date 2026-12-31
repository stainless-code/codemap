//! What a value is, written down so that it can be looked up once all files are
//! known: the name of a type, a path such as `[api, .save, []]`, or an object
//! with known properties. It lives in the arena, so longer paths share the
//! shorter ones they are made from.

use std::collections::hash_map::Entry;

use codemap_text::count;
use oxc::allocator::Allocator;
use rustc_hash::FxHashMap;
use serde::ser::{SerializeMap, SerializeSeq};
use serde::{Serialize, Serializer};

#[derive(Debug, Clone, Copy)]
pub enum ValueType<'a> {
    Name(&'a str),
    Path(&'a Path<'a>),
    Properties(&'a [(&'a str, Self)]),
}

#[derive(Debug, Clone, Copy)]
pub enum Path<'a> {
    Root(Root<'a>),
    Step(&'a Self, Step<'a>),
}

#[derive(Debug, Clone, Copy)]
pub enum Root<'a> {
    Variable(&'a str),
    /// A type, and the names that something else adds to it.
    Type(ValueType<'a>, Option<&'a [&'a str]>),
    /// Nothing for a path that is only known when the code runs.
    Import(Option<&'a str>),
    /// `this` in the class with this scope.
    This {
        scope: u32,
        is_static: bool,
    },
    /// The first argument, if it is a class or one of these types.
    Argument(&'a [&'a str]),
    /// A type whose values are classes.
    Constructs(&'a [&'a str]),
}

#[derive(Debug, Clone, Copy)]
pub enum Step<'a> {
    /// With `#` in front if it is private.
    Property(&'a str),
    /// With the type of the first argument.
    Call(Option<ValueType<'a>>),
    New,
    Await,
    Promise,
    /// Or something else: a default value, or a property that isn't known.
    Or,
}

impl<'a> ValueType<'a> {
    pub fn root(root: Root<'a>, arena: &'a Allocator) -> Self {
        Self::Path(arena.alloc(Path::Root(root)))
    }

    /// What is left of the known properties, in the order that `Object.entries`
    /// has in JavaScript: numbers first, then as written. The last one of a name
    /// counts.
    pub fn properties(
        entries: impl IntoIterator<Item = (Option<&'a str>, Option<Self>)>,
        arena: &'a Allocator,
    ) -> Option<Self> {
        let mut known: Vec<(&'a str, Option<Self>)> = Vec::new();
        let mut places: FxHashMap<&str, usize> = FxHashMap::default();
        for (name, value) in entries {
            let Some(name) = name else { continue };
            match places.entry(name) {
                Entry::Occupied(place) => known[*place.get()].1 = value,
                Entry::Vacant(place) => {
                    place.insert(known.len());
                    known.push((name, value));
                }
            }
        }
        let mut known: Vec<_> =
            known.into_iter().filter_map(|(name, value)| Some((name, value?))).collect();
        known.sort_by_key(|(name, _)| array_index(name).map_or((1, 0), |index| (0, index)));
        (!known.is_empty()).then(|| Self::Properties(arena.alloc_slice_copy(&known)))
    }

    pub fn step(self, step: Step<'a>, arena: &'a Allocator) -> Option<Self> {
        let path = match self {
            Self::Properties(_) if let Step::Property(name) = step => {
                return self.own_property(name);
            }
            Self::Name(_) | Self::Properties(_) => arena.alloc(Path::Root(Root::Type(self, None))),
            Self::Path(path) => path,
        };
        if matches!(step, Step::Await) {
            match *path {
                Path::Step(Path::Root(Root::Type(settled, None)), Step::Promise) => {
                    return Some(*settled);
                }
                Path::Step(before, Step::Promise) => return Some(Self::Path(before)),
                _ => {}
            }
        }
        Some(Self::Path(arena.alloc(Path::Step(path, step))))
    }

    /// Whether it starts at a module that is loaded when the code runs.
    pub fn is_of_load(self) -> bool {
        let Self::Path(mut path) = self else { return false };
        let mut is_called = false;
        loop {
            match path {
                Path::Step(before, step) => {
                    is_called = matches!(step, Step::Call(_));
                    path = before;
                }
                Path::Root(Root::Import(_)) => return true,
                Path::Root(root) => return is_called && matches!(root, Root::Variable("require")),
            }
        }
    }

    pub fn own_property(self, name: &str) -> Option<Self> {
        let Self::Properties(known) = self else { return None };
        known.iter().find(|(other, _)| *other == name).map(|(_, value)| *value)
    }

    pub fn to_json(self) -> String {
        serde_json::to_string(&self).expect("only strings and numbers")
    }
}

/// `0`, `7` or `42`, but not `07`: JavaScript sorts such keys as numbers.
fn array_index(name: &str) -> Option<u32> {
    let index = name.parse().ok().filter(|&index| index < u32::MAX)?;
    let is_plain = name == "0" || !name.starts_with(['0', '+']);
    is_plain.then_some(index)
}

impl Serialize for ValueType<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Name(name) => serializer.serialize_str(name),
            Self::Path(path) => path.serialize(serializer),
            Self::Properties(known) => serializer.collect_map(known.iter().copied()),
        }
    }
}

impl Serialize for Path<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut steps = Vec::new();
        let mut path = self;
        let root = loop {
            match path {
                Self::Root(root) => break root,
                Self::Step(before, step) => {
                    steps.push(step);
                    path = before;
                }
            }
        };
        let mut parts = serializer.serialize_seq(Some(steps.len() + 1))?;
        parts.serialize_element(root)?;
        for step in steps.iter().rev() {
            parts.serialize_element(step)?;
        }
        parts.end()
    }
}

impl Serialize for Root<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut fields = match self {
            Self::Variable(name) => return serializer.serialize_str(name),
            _ => serializer.serialize_map(None)?,
        };
        match self {
            Self::Variable(_) => {}
            Self::Type(value, without) => {
                fields.serialize_entry("type", value)?;
                if let Some(without) = without {
                    fields.serialize_entry("without", without)?;
                }
            }
            Self::Import(module) => fields.serialize_entry("import", module)?,
            Self::This { scope, is_static } => {
                fields.serialize_entry("this", scope)?;
                if *is_static {
                    fields.serialize_entry("isStatic", &true)?;
                }
            }
            Self::Argument(types) => fields.serialize_entry("argument", types)?,
            Self::Constructs(types) => fields.serialize_entry("constructs", types)?,
        }
        fields.end()
    }
}

impl Serialize for Step<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Property(name) => serializer.collect_str(&format_args!(".{name}")),
            Self::Call(argument) => serializer.collect_seq(argument),
            Self::New => serializer.serialize_str("new"),
            Self::Await => serializer.serialize_str("await"),
            Self::Promise => serializer.serialize_str("promise"),
            Self::Or => serializer.serialize_str("or"),
        }
    }
}

/// The text of a number that counts something.
pub(crate) fn index_text(index: usize, arena: &Allocator) -> &str {
    arena.alloc_str(&count(index).to_string())
}
