//! Names that are declared, but not as a symbol of the index: the parameters of
//! function types, `infer U`, the own name of a function expression. A reference
//! to one of them must not lead to a symbol with the same name further out.

use std::collections::hash_map::Entry;

use oxc::ast::ast::{TSEnumDeclaration, TSEnumMemberName, TSTypeParameterDeclaration};

use rustc_hash::FxHashMap;

use crate::ast::Params;
use crate::context::Context;
use crate::patterns::Pattern;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Space {
    Type,
    Value,
}

#[derive(Default)]
pub(crate) struct UnindexedNames<'a> {
    /// The open parts that declare a name, as indexes of `parts`.
    names: FxHashMap<Name<'a>, Vec<usize>>,
    parts: Vec<Part<'a>>,
    /// The conditional types around the walk, as indexes of `parts`.
    conditionals: Vec<usize>,
}

type Name<'a> = (&'a str, Space);

struct Part<'a> {
    scope_local_id: u32,
    names: Vec<Name<'a>>,
}

impl<'a> UnindexedNames<'a> {
    pub(crate) fn enter(&mut self, scope_local_id: u32) {
        self.parts.push(Part { scope_local_id, names: Vec::new() });
    }

    pub(crate) fn exit(&mut self) {
        let Some(part) = self.parts.pop() else { return };
        for name in part.names {
            if let Entry::Occupied(mut parts) = self.names.entry(name) {
                parts.get_mut().retain(|&part| part < self.parts.len());
                if parts.get().is_empty() {
                    parts.remove();
                }
            }
        }
    }

    /// Adds a name to the innermost part.
    pub(crate) fn add(&mut self, text: &'a str, space: Space) {
        if let Some(part) = self.parts.len().checked_sub(1) {
            self.add_to(part, text, space);
        }
    }

    fn add_to(&mut self, part: usize, text: &'a str, space: Space) {
        self.parts[part].names.push((text, space));
        self.names.entry((text, space)).or_default().push(part);
    }

    pub(crate) fn add_type_parameters(
        &mut self,
        parameters: Option<&TSTypeParameterDeclaration<'a>>,
    ) {
        for parameter in parameters.into_iter().flat_map(|parameters| &parameters.params) {
            self.add(parameter.name.name.as_str(), Space::Type);
        }
    }

    pub(crate) fn enter_signature(
        &mut self,
        cx: &Context<'a>,
        type_parameters: Option<&TSTypeParameterDeclaration<'a>>,
        params: Params<'a>,
    ) {
        self.enter(cx.scopes.lookup_id());
        for param in params.iter() {
            for binding in Pattern::Param(param).bindings(cx) {
                self.add(binding.name, Space::Value);
            }
        }
        self.add_type_parameters(type_parameters);
    }

    pub(crate) fn enter_enum(&mut self, cx: &Context<'a>, node: &TSEnumDeclaration<'a>) {
        self.enter(cx.scopes.lookup_id());
        for member in &node.body.members {
            if let TSEnumMemberName::Identifier(name) = &member.id {
                self.add(name.name.as_str(), Space::Value);
            }
        }
    }

    pub(crate) fn enter_conditional(&mut self, scope_local_id: u32) {
        self.conditionals.push(self.parts.len());
        self.enter(scope_local_id);
    }

    pub(crate) fn exit_conditional(&mut self) {
        self.conditionals.pop();
        self.exit();
    }

    pub(crate) fn infer(&mut self, name: &'a str) {
        if let Some(&conditional) = self.conditionals.last() {
            self.add_to(conditional, name, Space::Type);
        }
    }

    /// The scope where such a name was declared, if there is one.
    pub(crate) fn scope_of(&self, name: &str, space: Space) -> Option<u32> {
        // Mostly, there are none.
        if self.names.is_empty() {
            return None;
        }
        let innermost = self.names.get(&(name, space))?.iter().max()?;
        Some(self.parts[*innermost].scope_local_id)
    }
}
