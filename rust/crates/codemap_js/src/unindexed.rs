//! Names that are declared, but not as a symbol of the index: the parameters of
//! function types, `infer U`, the own name of a function expression. A reference
//! to one of them must not lead to a symbol with the same name further out.

use oxc::ast::ast::{TSEnumDeclaration, TSEnumMemberName, TSTypeParameterDeclaration};

use crate::ast::Params;
use crate::context::Context;
use crate::patterns::Pattern;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Space {
    Type,
    Value,
}

#[derive(Default)]
pub(crate) struct UnindexedNames<'a> {
    names: Vec<Name<'a>>,
    /// The scope of each open part, and whether names were added to it.
    parts: Vec<(u32, bool)>,
    /// The conditional types around the walk, as indexes of `parts`.
    conditionals: Vec<usize>,
}

struct Name<'a> {
    text: &'a str,
    space: Space,
    part: usize,
}

impl<'a> UnindexedNames<'a> {
    pub(crate) fn enter(&mut self, scope_local_id: u32) {
        self.parts.push((scope_local_id, false));
    }

    pub(crate) fn exit(&mut self) {
        if let Some((_, true)) = self.parts.pop() {
            let open = self.parts.len();
            self.names.retain(|name| name.part < open);
        }
    }

    /// Adds a name to the innermost part.
    pub(crate) fn add(&mut self, text: &'a str, space: Space) {
        if let Some(part) = self.parts.len().checked_sub(1) {
            self.add_to(part, text, space);
        }
    }

    fn add_to(&mut self, part: usize, text: &'a str, space: Space) {
        self.parts[part].1 = true;
        self.names.push(Name { text, space, part });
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
        let found = self.names.iter().filter(|known| known.space == space && known.text == name);
        found.map(|known| known.part).max().map(|part| self.parts[part].0)
    }
}
