//! What a file says about the values in it: which type a variable has, and which way leads
//! to the object of a call. The format is in `docs/plans/written-types.md`.

use codemap_facts::{Way, method_step};
use tree_sitter::Node;

use crate::grammar::Role;
use crate::walk::Walk;

/// Calls and dots behind each other.
const MOST_STEPS: usize = 12;

/// `T` of `class Box<T extends Shape>`
#[derive(Debug)]
pub(crate) struct TypeParam<'a> {
    pub(crate) name: &'a str,
    pub(crate) bound: Option<Way>,
}

/// The class of `new Base() { … }`.
#[derive(Debug)]
pub(crate) struct Nameless<'a> {
    /// How many types and functions with a name are around it.
    pub(crate) around: usize,
    pub(crate) base: Option<Way>,
    /// The methods that it declares itself. They have no symbol of a type.
    pub(crate) methods: Vec<&'a str>,
}

/// What a variable of a function holds.
#[derive(Clone, Debug)]
pub(crate) struct Local<'a> {
    pub(crate) name: &'a str,
    /// Nothing if nobody has written it down.
    pub(crate) holds: Option<Way>,
}

impl<'a> Walk<'a> {
    /// `Store` for `Store<K>`, a list for `Store[]`, and `Shape` for a `T extends Shape`.
    /// Nothing for `int`, for `var`, and for a `T` that can be everything.
    pub(crate) fn written_type(&self, node: Node) -> Option<Way> {
        self.type_of(node, |param| param.bound.clone())
    }

    /// The same, but nothing for any `T`.
    pub(crate) fn type_without_params(&self, node: Node) -> Option<Way> {
        self.type_of(node, |_| None)
    }

    fn type_of(&self, node: Node, of_param: fn(&TypeParam) -> Option<Way>) -> Option<Way> {
        match self.grammar.role(node) {
            Role::TypeName | Role::TypePath => {
                let name = self.text(node);
                match self.type_param(name) {
                    Some(param) => of_param(param),
                    None if name == self.grammar.grammar.inferred => None,
                    None => Some(Way::of_type(&without_args(name))),
                }
            }
            Role::GenericType => self.type_of(node.named_child(0)?, of_param),
            Role::ArrayType => {
                let element = node.child_by_field_id(self.grammar.element)?;
                let mut way = self.type_of(element, of_param)?;
                let depth = node.child_by_field_id(self.grammar.dimensions);
                let depth = depth.map_or(1, |all| self.text(all).matches('[').count());
                for _ in 0..depth {
                    way = way.listed();
                }
                Some(way)
            }
            Role::AnnotatedType => {
                let mut cursor = node.walk();
                let last = node.named_children(&mut cursor).last()?;
                self.type_of(last, of_param)
            }
            _ => None,
        }
    }

    pub(crate) fn type_param(&self, name: &str) -> Option<&TypeParam<'a>> {
        let around = self.around.iter().rev();
        around.flat_map(|around| &around.type_params).find(|param| param.name == name)
    }

    /// `Store a = open(), b;`
    pub(crate) fn add_locals(&mut self, node: Node) {
        let Some(typ) = node.child_by_field_id(self.grammar.typ) else { return };
        let written = self.written_type(typ);
        let is_inferred = self.text(typ) == self.grammar.grammar.inferred;
        let mut cursor = node.walk();
        let declarators: Vec<_> = node
            .named_children(&mut cursor)
            .filter(|child| self.grammar.role(*child) == Role::Declarator)
            .collect();
        for declarator in declarators {
            let Some(name) = declarator.child_by_field_id(self.grammar.name) else { continue };
            let value = declarator.child_by_field_id(self.grammar.value);
            let holds = if is_inferred {
                value.and_then(|value| self.way_to(value))
            } else if declarator.child_by_field_id(self.grammar.dimensions).is_some() {
                None
            } else {
                written.clone()
            };
            self.locals.push(Local { name: self.text(name), holds });
        }
    }

    /// A variable with its type beside it: a parameter, `for (Store each : all)`,
    /// `catch (Problem problem)`, `value instanceof Store store`.
    pub(crate) fn add_local(&mut self, node: Node) {
        let Some(name) = self.name_of_param(node) else { return };
        let is_rest = self.grammar.role(node) == Role::RestParam;
        let typ = node
            .child_by_field_id(self.grammar.typ)
            .or_else(|| node.child_by_field_id(self.grammar.right))
            .or_else(|| self.type_without_field(node));
        let written = typ.and_then(|typ| self.written_type(typ));
        let holds = if is_rest { written.map(Way::listed) } else { written };
        self.locals.push(Local { name: self.text(name), holds });
    }

    /// `each -> …` and `(a, b) -> …`: nobody has written what they are.
    pub(crate) fn add_untyped(&mut self, lambda: Node) {
        let Some(params) = lambda.child_by_field_id(self.grammar.parameters) else { return };
        if self.grammar.role(params) == Role::Name {
            self.locals.push(Local { name: self.text(params), holds: None });
            return;
        }
        let mut cursor = params.walk();
        for param in params.named_children(&mut cursor) {
            if self.grammar.role(param) == Role::Name {
                self.locals.push(Local { name: self.text(param), holds: None });
            }
        }
    }

    /// The way to a value. Nothing if the file doesn't say it.
    pub(crate) fn way_to(&self, node: Node) -> Option<Way> {
        self.way_in(node, MOST_STEPS)
    }

    fn way_in(&self, node: Node, left: usize) -> Option<Way> {
        let left = left.checked_sub(1)?;
        let grammar = self.grammar;
        match grammar.role(node) {
            Role::Name => {
                let name = self.text(node);
                match self.locals.iter().rev().find(|local| local.name == name) {
                    Some(local) => local.holds.clone(),
                    None => Some(Way::of_name(name)),
                }
            }
            Role::Itself => match self.nameless_here() {
                None => Some(Way::of_name(self.text(node))),
                Some(base) => base.clone().filter(|_| node.kind() == "super"),
            },
            Role::Text => Some(Way::of_type("String")),
            Role::ClassLiteral => Some(Way::of_type("Class")),
            // `outer.new Inner()` is one of the type of `outer`.
            Role::Creation if node.child(0).is_some_and(|first| first.is_named()) => None,
            // `new Base() { … }` has methods of its own.
            Role::Creation if self.has_methods(node) => None,
            Role::Creation | Role::Cast => self.written_type(node.child_by_field_id(grammar.typ)?),
            Role::Brackets => self.way_in(node.named_child(0)?, left),
            Role::Index => {
                Some(self.way_in(node.child_by_field_id(grammar.array)?, left)?.element())
            }
            Role::Access => {
                let object = node.child_by_field_id(grammar.object)?;
                let field = self.text(node.child_by_field_id(grammar.field)?);
                Some(self.way_in(object, left)?.member(field))
            }
            Role::Call => {
                let name = self.text(node.child_by_field_id(grammar.name)?);
                let args = self.args(node).unwrap_or(0);
                match node.child_by_field_id(grammar.object) {
                    Some(object) => Some(self.way_in(object, left)?.method(name, args)),
                    None if self.nameless_here().is_some() => None,
                    None => Some(Way::of_name(&method_step(name, args))),
                }
            }
            _ => None,
        }
    }

    fn has_methods(&self, creation: Node) -> bool {
        let mut cursor = creation.walk();
        let mut parts = creation.named_children(&mut cursor);
        parts.find(|part| self.grammar.role(*part) == Role::Body).is_some_and(|body| {
            let mut cursor = body.walk();
            body.named_children(&mut cursor).any(|member| self.grammar.role(member).is_function())
        })
    }

    pub(crate) fn args(&self, call: Node) -> Option<usize> {
        let args = call.child_by_field_id(self.grammar.arguments)?;
        Some(args.named_children(&mut args.walk()).filter(|one| !one.is_extra()).count())
    }

    /// The base of the class without a name around, if no other type stands in between:
    /// `new Base() { … }`.
    pub(crate) fn nameless_here(&self) -> Option<&Option<Way>> {
        self.all_nameless().next().map(|innermost| &innermost.base)
    }

    /// The object of `name()` as JSON. In a class without a name, it can be one of its base,
    /// and `null` says that nobody knows.
    pub(crate) fn way_without_object(&self, name: &str) -> Option<String> {
        let base = self.nameless_here()?;
        let is_only = self.all_nameless().nth(1).is_none();
        let is_own = self.all_nameless().any(|nameless| nameless.methods.contains(&name));
        let base = base.as_ref().filter(|_| is_only && !is_own);
        Some(json_or_null(base))
    }

    fn all_nameless(&self) -> impl Iterator<Item = &Nameless<'a>> {
        let innermost = self.around.iter().rposition(|around| around.kind.is_some());
        let is_here = move |nameless: &&Nameless| Some(nameless.around) > innermost;
        self.nameless.iter().rev().take_while(is_here)
    }

    pub(crate) fn open_nameless(&mut self, body: Node<'_>, base: Option<Way>) {
        let mut cursor = body.walk();
        let methods = body
            .named_children(&mut cursor)
            .filter(|member| self.grammar.role(*member).is_function())
            .filter_map(|method| method.child_by_field_id(self.grammar.name))
            .map(|name| self.text(name))
            .collect();
        self.nameless.push(Nameless { around: self.around.len(), base, methods });
    }
}

pub(crate) fn json_or_null(way: Option<&Way>) -> String {
    way.and_then(Way::to_json).unwrap_or_else(|| "null".to_owned())
}

/// `Outer<K>.@Nullable Inner<V>` is `Outer.Inner`.
pub(crate) fn without_args(name: &str) -> String {
    let mut depth = 0_usize;
    let mut is_annotation = false;
    name.chars()
        .filter(|c| {
            match c {
                '<' | '(' => depth += 1,
                '>' | ')' => {
                    depth = depth.saturating_sub(1);
                    return false;
                }
                '@' if depth == 0 => is_annotation = true,
                c if depth == 0 && c.is_whitespace() => is_annotation = false,
                _ => return depth == 0 && !is_annotation,
            }
            false
        })
        .collect()
}
