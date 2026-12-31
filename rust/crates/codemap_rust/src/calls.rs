//! Who calls what, by the names in the code, and calls that say something by
//! themselves.

use codemap_facts::Call;
use ra_ap_syntax::TextRange;
use ra_ap_syntax::ast::{self, AstNode, HasArgList};

use crate::paths::{Name, joined};
use crate::types::{as_text, from_inside};
use crate::walk::Walk;

/// `Some(store)` makes a value and runs nothing.
const VARIANTS: [&str; 3] = ["Some", "Ok", "Err"];

impl<'a> Walk<'a> {
    /// `Command.find` of the function around, or `<module>`.
    pub(crate) fn path_of_caller(&self) -> String {
        let around = self.caller();
        around.map_or_else(|| "<module>".to_owned(), |(_, name)| name.to_owned())
    }

    fn caller(&self) -> Option<(usize, &str)> {
        let mut around = self.around.iter().rev();
        around.find_map(|one| Some((one.symbol.filter(|_| one.of_type.is_none())?, &*one.name)))
    }

    /// `callee` is what stands in front of the brackets, its last name at `range`.
    pub(crate) fn add_call(
        &mut self,
        callee: String,
        range: TextRange,
        args: Option<usize>,
        is_method: bool,
    ) {
        let (at, end) = self.columns(self.name_at(range).1);
        let caller = self.caller();
        let (caller, caller_path) = (caller.map(|(symbol, _)| symbol), self.path_of_caller());
        let first = callee.split(['.', ':']).next().unwrap_or_default();
        let is_local = !is_method
            && if callee.contains("::") {
                self.is_type_parameter(first)
            } else {
                self.local(first).is_some()
            };
        let own_class = matches!(first, "Self" | "self").then(|| self.own_type()).flatten();
        self.facts.calls.push(Call {
            caller,
            caller_name: caller.map_or("<module>", |symbol| self.facts.symbols[symbol].name),
            caller_path,
            own_class: own_class.map(|(_, scope)| scope),
            at,
            end,
            args,
            is_method,
            scope: (!is_local).then_some(self.innermost().scope),
            receiver: None,
            callee,
            is_constructor: false,
            is_fixture: false,
        });
    }

    pub(crate) fn push_call(&mut self, call: &ast::CallExpr) {
        let args = call.arg_list().map(|list| list.args().count());
        let mut called = call.expr();
        while let Some(ast::Expr::ParenExpr(inner)) = &called {
            called = inner.expr();
        }
        match &called {
            Some(ast::Expr::PathExpr(one)) => {
                let Some(path) = one.path() else { return };
                let Some(names) = self.segments(&path) else {
                    self.push_call_of_trait(&path, args);
                    return;
                };
                let (last, range) = *names.last().expect("a path has a name");
                if names.len() == 1 && VARIANTS.contains(&last) {
                    return;
                }
                self.mark_call(&names, call);
                let callee = joined(&names);
                self.add_call(callee, range, args, false);
            }
            // `(self.read)(path)`: a field that holds a function.
            Some(ast::Expr::FieldExpr(one)) => {
                if let (Some(object), Some(name)) = (one.expr(), one.name_ref()) {
                    let callee = format!("{}.{}", self.object(&object), self.name_of_ref(&name));
                    self.add_call(callee, name.syntax().text_range(), args, true);
                }
            }
            _ => {}
        }
    }

    /// `<Store as Default>::default()`
    fn push_call_of_trait(&mut self, path: &ast::Path, args: Option<usize>) {
        let Some(name) = path.segment().and_then(|one| one.name_ref()) else { return };
        let anchor = path.qualifier().and_then(|one| one.segment()?.type_anchor());
        let anchor = anchor.and_then(|one| one.syntax().children().find_map(ast::Type::cast));
        let owner = anchor.as_ref().and_then(|typ| self.name_of_type(typ)).unwrap_or("*");
        let callee = format!("{owner}::{}", self.name_of_ref(&name));
        self.add_call(callee, name.syntax().text_range(), args, false);
    }

    pub(crate) fn push_method_call(&mut self, call: &ast::MethodCallExpr) {
        let (Some(object), Some(name)) = (call.receiver(), call.name_ref()) else { return };
        let args = call.arg_list().map(|list| list.args().count());
        let callee = format!("{}.{}", self.object(&object), self.name_of_ref(&name));
        let receiver = self.value(&object).filter(|_| !self.is_of_pin(call));
        let receiver = receiver.map(from_inside).filter(|way| !way.is_null());
        let receiver = receiver.as_ref().and_then(as_text);
        self.add_call(callee, name.syntax().text_range(), args, true);
        let is_of_pin = self.is_of_pin(call);
        let call = self.facts.calls.last_mut().expect("it was just added");
        call.receiver = receiver;
        if is_of_pin {
            call.own_class = None;
        }
    }

    /// `self.core` of `self.core.find()`. Of a call only the last name: a long chain
    /// would be read again for each of its calls.
    fn object(&self, object: &ast::Expr) -> String {
        match object {
            ast::Expr::PathExpr(one) => one.path().and_then(|path| self.written(&path)),
            ast::Expr::FieldExpr(one) => one.expr().zip(one.name_ref()).map(|(object, name)| {
                format!("{}.{}", self.object(&object), self.name_of_ref(&name))
            }),
            ast::Expr::MethodCallExpr(one) => {
                one.name_ref().map(|name| format!("{}()", self.name_of_ref(&name)))
            }
            ast::Expr::CallExpr(one) => match one.expr() {
                Some(ast::Expr::PathExpr(path)) => {
                    let written = path.path().and_then(|path| self.written(&path));
                    written.map(|written| format!("{written}()"))
                }
                _ => None,
            },
            ast::Expr::RefExpr(_)
            | ast::Expr::ParenExpr(_)
            | ast::Expr::TryExpr(_)
            | ast::Expr::AwaitExpr(_) => {
                let inner = object.syntax().children().find_map(ast::Expr::cast);
                inner.map(|inner| self.object(&inner))
            }
            _ => None,
        }
        .unwrap_or_else(|| "*".to_owned())
    }

    /// `load` of `load(path).await`, for the row about waiting.
    pub(crate) fn callee_of(&self, value: &ast::Expr) -> Option<String> {
        match value {
            ast::Expr::CallExpr(one) => match one.expr()? {
                ast::Expr::PathExpr(path) => self.written(&path.path()?),
                _ => None,
            },
            ast::Expr::MethodCallExpr(one) => Some(format!(
                "{}.{}",
                self.object(&one.receiver()?),
                self.name_of_ref(&one.name_ref()?)
            )),
            _ => None,
        }
    }

    fn mark_call(&mut self, names: &[Name<'a>], call: &ast::CallExpr) {
        let last_two = |first: &str| {
            let [.., (module, _), (name, _)] = names else { return None };
            (*module == first).then_some(*name)
        };
        if let Some("var" | "var_os" | "set_var" | "remove_var") = last_two("env")
            && let Some(ast::Expr::Literal(name)) =
                call.arg_list().and_then(|list| list.args().next())
            && let Some(name) = unquoted(self.text_of(&name))
        {
            self.mark("process-env", call.syntax().text_range(), Some(name));
        }
    }
}

/// What stands between the quotes of a plain text.
pub(crate) fn unquoted(literal: &str) -> Option<&str> {
    literal.strip_prefix('"')?.strip_suffix('"')
}
