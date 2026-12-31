//! `Some(store)`, `Point { x, y }` and other places that give names to values.

use ra_ap_syntax::ast::{self, AstNode, HasName};
use serde_json::Value;

use crate::walk::Walk;

impl<'a> Walk<'a> {
    /// `given` is what is known about the value that has to fit.
    pub(crate) fn pattern(&mut self, pattern: &ast::Pat, given: Option<&Value>) {
        self.named_by(pattern);
        self.bind(pattern, given);
    }

    /// What a pattern names that is there already.
    fn named_by(&mut self, pattern: &ast::Pat) {
        match pattern {
            ast::Pat::IdentPat(one) => {
                if self.variable_of(one).is_none()
                    && let Some(name) = one.name()
                {
                    self.refer(name.syntax().text_range(), "value", false);
                }
                if let Some(inner) = one.pat() {
                    self.named_by(&inner);
                }
            }
            ast::Pat::TupleStructPat(one) => {
                if let Some(path) = one.path() {
                    self.path(&path, "value");
                }
                one.fields().for_each(|field| self.named_by(&field));
            }
            ast::Pat::RecordPat(one) => {
                if let Some(path) = one.path() {
                    self.path(&path, "value");
                }
                let fields = one.record_pat_field_list();
                for field in fields.iter().flat_map(ast::RecordPatFieldList::fields) {
                    // `Point { x }` names the field and the variable at once.
                    let name = match (field.name_ref(), field.pat()) {
                        (Some(name), _) => Some(name.syntax().text_range()),
                        (None, Some(ast::Pat::IdentPat(one))) => {
                            one.name().map(|name| name.syntax().text_range())
                        }
                        _ => None,
                    };
                    if let Some(name) = name {
                        self.refer(name, "member", false);
                    }
                    if let Some(inner) = field.pat() {
                        self.named_by(&inner);
                    }
                }
            }
            _ => {
                for child in pattern.syntax().children() {
                    match ast::Pat::cast(child.clone()) {
                        Some(inner) => self.named_by(&inner),
                        None => self.node(&child),
                    }
                }
            }
        }
    }

    /// The name that a pattern gives to a value. `MAX` is a constant and `None` a
    /// variant: the compiler looks whether there is one, and warns if a variable is
    /// written like it.
    pub(crate) fn variable_of(&self, one: &ast::IdentPat) -> Option<&'a str> {
        let name = self.name_of(&one.name()?);
        let is_plain =
            one.mut_token().is_none() && one.ref_token().is_none() && one.at_token().is_none();
        (!is_plain || !name.starts_with(char::is_uppercase)).then_some(name)
    }
}
