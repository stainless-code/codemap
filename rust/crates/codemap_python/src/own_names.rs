//! Code that asks for the names of its own file by a text: `globals()["save"]`,
//! `eval("save()")`.

use ruff_python_ast::visitor::{Visitor, walk_expr};
use ruff_python_ast::{Expr, ExprCall, ExprContext, ExprStringLiteral, PySourceType};
use ruff_text_size::{Ranged, TextRange};

use crate::names::Search;
use crate::walk::{AroundKind, Walk};

/// In `runtime_markers`: which names the code asks for is only known when it runs.
const COMPUTED: &str = "own-names";

impl<'a> Walk<'a> {
    /// The name in `globals()["save"]`, `globals().get("save")` and
    /// `getattr(sys.modules[__name__], "save")`.
    pub(crate) fn own_name(&self, expression: &Expr) -> Option<TextRange> {
        let name = match expression {
            Expr::Subscript(one) if one.ctx != ExprContext::Store && self.has_own(&one.value) => {
                one.slice.as_string_literal_expr()
            }
            Expr::Call(call) => match &*call.func {
                Expr::Attribute(method)
                    if method.attr.id == "get" && self.has_own(&method.value) =>
                {
                    call.arguments.args.first()?.as_string_literal_expr()
                }
                Expr::Name(function) if function.id == "getattr" => {
                    let [object, name, ..] = &*call.arguments.args else { return None };
                    is_own_module(object).then(|| name.as_string_literal_expr()).flatten()
                }
                _ => None,
            },
            _ => None,
        }?;
        Some(self.place_in_quotes(name))
    }

    /// Whether the expression only asks for names of the file, and is done with.
    pub(crate) fn asks_for_own_name(&mut self, expression: &'a Expr) -> bool {
        if let Some(name) = self.own_name(expression) {
            self.push_reference(self.text(name), name, "value", 0, false);
            self.note_own_name(name);
            if let Expr::Call(call) = expression {
                call.arguments.args.first().into_iter().for_each(|one| self.own_module(one));
                call.arguments.args.iter().skip(1).for_each(|value| self.visit_expr(value));
            }
            return true;
        }
        match expression {
            // These make names, and read none.
            Expr::Subscript(one) if one.ctx == ExprContext::Store => {
                let is_own = self.has_own(&one.value) || is_own_module(expression);
                if is_own {
                    self.own_module(expression);
                    self.visit_expr(&one.slice);
                }
                is_own
            }
            Expr::Call(call) => {
                // The first argument of `setattr` is the module.
                let own_arguments = match &*call.func {
                    Expr::Attribute(method) => {
                        (method.attr.id == "update" && self.has_own(&method.value)).then_some(0)
                    }
                    Expr::Name(function) => (function.id == "setattr"
                        && call.arguments.args.first().is_some_and(is_own_module))
                    .then_some(1),
                    _ => None,
                };
                if let Some(first) = own_arguments {
                    call.arguments.args.iter().take(first).for_each(|one| self.own_module(one));
                    let named = call.arguments.keywords.iter().map(|keyword| &keyword.value);
                    let values = call.arguments.args.iter().skip(first).chain(named);
                    values.for_each(|value| self.visit_expr(value));
                } else if self.has_own(expression) {
                    self.mark(COMPUTED, expression.range(), Some(self.text(expression.range())));
                }
                own_arguments.is_some()
            }
            Expr::Subscript(_) if is_own_module(expression) => {
                self.mark(COMPUTED, expression.range(), Some(self.text(expression.range())));
                false
            }
            _ => false,
        }
    }

    /// `sys` in `sys.modules[__name__]` is used like any other name.
    fn own_module(&mut self, expression: &'a Expr) {
        if let Expr::Subscript(one) = expression
            && is_own_module(expression)
        {
            self.visit_expr(&one.value);
        }
    }

    /// `globals()`, and what is the same outside of functions: `locals()` and `vars()`.
    fn has_own(&self, expression: &Expr) -> bool {
        let Expr::Call(call) = expression else { return false };
        let Expr::Name(function) = &*call.func else { return false };
        let is_module = self.innermost().kind == AroundKind::Module;
        call.arguments.is_empty()
            && (function.id == "globals" || is_module && matches!(&*function.id, "locals" | "vars"))
            && self.search(&function.id) != Search::Variable
    }

    /// `exec(text)` and `eval(text)` see the names of the file, unless they get others.
    pub(crate) fn run_text(&mut self, call: &'a ExprCall) {
        let Some(code) = call.arguments.args.first() else { return };
        let is_apart = call.arguments.find_argument_value("globals", 1);
        if is_apart.is_some_and(|names| !self.has_own(names)) {
            return;
        }
        match code {
            Expr::StringLiteral(text) if text.value.iter().count() == 1 => {
                self.names_in_text(text);
            }
            _ => self.mark(COMPUTED, call.range(), Some(self.text(code.range()))),
        }
    }

    pub(crate) fn names_in_text(&mut self, text: &ExprStringLiteral) {
        let place = self.place_in_quotes(text);
        let code = self.text(place).trim_ascii_start();
        // As much in front as in the file, so that all places fit.
        let before = place.end().to_usize() - code.len();
        let code = format!("{}{code}", "\n".repeat(before));
        let parsed = ruff_python_parser::parse_unchecked_source(&code, PySourceType::Python);
        NamesInText { walk: self }.visit_body(parsed.suite());
    }
}

/// Only what the text uses. What it declares is there only while it runs.
struct NamesInText<'w, 'a> {
    walk: &'w mut Walk<'a>,
}

impl<'t> Visitor<'t> for NamesInText<'_, '_> {
    fn visit_expr(&mut self, expression: &'t Expr) {
        match expression {
            Expr::Name(name) if name.ctx == ExprContext::Load => self.walk.name(name),
            Expr::Attribute(attribute) => {
                if !self.walk.attribute(attribute) {
                    self.visit_expr(&attribute.value);
                }
            }
            _ => walk_expr(self, expression),
        }
    }
}

/// `sys.modules[__name__]`
fn is_own_module(expression: &Expr) -> bool {
    let Expr::Subscript(one) = expression else { return false };
    let Expr::Attribute(modules) = &*one.value else { return false };
    let is_sys = matches!(&*modules.value, Expr::Name(sys) if sys.id == "sys");
    is_sys
        && modules.attr.id == "modules"
        && matches!(&*one.slice, Expr::Name(name) if name.id == "__name__")
}
