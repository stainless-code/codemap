//! `Some(store)`, `Point { x, y }` and other places that give names to values.

use ra_ap_syntax::SyntaxNode;
use ra_ap_syntax::ast::{self, AstNode, HasName};

use crate::walk::{Local, Walk};

impl Walk<'_> {
    pub(crate) fn pattern(&mut self, node: &SyntaxNode) {
        match ast::Pat::cast(node.clone()) {
            Some(ast::Pat::IdentPat(one)) => self.name_in_pattern(&one),
            Some(ast::Pat::TupleStructPat(one)) => {
                if let Some(path) = one.path() {
                    self.path(&path, "value");
                }
                one.fields().for_each(|field| self.pattern(field.syntax()));
            }
            Some(ast::Pat::RecordPat(one)) => {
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
                    self.maybe(field.pat().as_ref());
                }
            }
            _ => self.children(node),
        }
    }

    fn name_in_pattern(&mut self, one: &ast::IdentPat) {
        let Some(name) = one.name() else { return };
        let (name, at) = self.name_at(name.syntax().text_range());
        let is_plain =
            one.mut_token().is_none() && one.ref_token().is_none() && one.at_token().is_none();
        // `MAX` is a constant and `None` a variant. The compiler looks whether there is
        // one, and warns if a variable is written like it.
        if is_plain && name.starts_with(char::is_uppercase) {
            self.refer(at, "value", false);
            return;
        }
        self.maybe(one.pat().as_ref());
        self.locals.push((name, Local::Variable));
    }
}
