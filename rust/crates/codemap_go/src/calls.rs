//! Who calls what, by the names in the code, and calls that say something by
//! themselves.

use codemap_facts::Call;
use gosyn::ast::{self, Expression};
use gosyn::token::LitKind;

use crate::walk::{Local, Walk};

/// `string(text)` makes a value of another type and runs nothing.
const TYPES: [&str; 22] = [
    "any",
    "bool",
    "byte",
    "complex128",
    "complex64",
    "error",
    "float32",
    "float64",
    "int",
    "int16",
    "int32",
    "int64",
    "int8",
    "rune",
    "string",
    "uint",
    "uint16",
    "uint32",
    "uint64",
    "uint8",
    "uintptr",
    "comparable",
];

/// What stands in front of the brackets.
struct Called {
    /// `client.Send`
    name: String,
    /// Where the last name in it starts.
    at: usize,
    is_method: bool,
}

impl<'a> Walk<'a> {
    pub(crate) fn call(&mut self, call: &ast::Call) {
        self.mark_call(call);
        self.push_call(call);
        // `func() { … }()` runs at once, so it is no level of its own.
        self.goes_on = true;
        self.expression(&call.func);
        let is_part_of_test = self.open_subtest(call);
        self.expressions(&call.args);
        if is_part_of_test {
            self.here().suites.pop();
        }
    }

    fn push_call(&mut self, call: &ast::Call) {
        let Some(called) = called(&call.func) else { return };
        let first = called.name.split('.').next().unwrap_or_default().trim_end_matches("()");
        let local = self.local(first);
        let is_variable = matches!(local, Some(Local::Variable(_)));
        let is_local = local.is_some();
        let receiver = self.receiver_of(&call.func);
        if !is_local && !called.is_method && TYPES.contains(&first) {
            return;
        }
        if let Some(open) = &mut self.open {
            open.calls_itself |= if open.is_method {
                let itself = open.receiver.map(|receiver| (receiver, open.name));
                itself.is_some() && called.name.split_once('.') == itself
            } else {
                called.name == open.name && !is_local
            };
        }
        let (at, end) = self.columns(called.at, self.places.end_of_token(called.at));
        let around = self.innermost();
        let caller = around.symbol;
        let (caller_name, caller_path) = match caller {
            Some(symbol) => (self.facts.symbols[symbol].name, around.name.clone()),
            None => ("<module>", "<module>".to_owned()),
        };
        self.facts.calls.push(Call {
            caller,
            caller_name,
            caller_path,
            own_class: None,
            at,
            end,
            args: call.dots.is_none().then_some(call.args.len()),
            is_method: called.is_method,
            scope: (!is_variable).then_some(around.scope),
            receiver,
            callee: called.name,
            is_constructor: false,
            is_fixture: false,
        });
    }

    /// The way to the object of a method. Nothing for a function of a package.
    fn receiver_of(&self, called: &Expression) -> Option<String> {
        match called {
            Expression::Selector(selector) if self.package_of(&selector.x).is_none() => {
                self.way_to_object(&selector.x)
            }
            Expression::Paren(inner) => self.receiver_of(&inner.expr),
            _ => None,
        }
    }

    /// `Getenv` of `os.Getenv`, if `os` is the package.
    pub(crate) fn member_of<'n>(&self, package: &str, called: &'n Expression) -> Option<&'n str> {
        let Expression::Selector(selector) = called else { return None };
        let (found, _) = self.package_of(&selector.x)?;
        (found.path == package).then_some(&*selector.sel.name)
    }

    fn mark_call(&mut self, call: &ast::Call) {
        // Asked only for short names: in a long chain, each call would look for its start.
        let whole = || (call.func.pos(), call.pos.1 + 1);
        let called = || (call.func.pos(), self.places.end(&call.func));
        if let Expression::Ident(name) = &*call.func
            && self.local(&name.name).is_none()
        {
            match &*name.name {
                "print" | "println" => self.mark("console", called(), Some(self.token(name.pos))),
                "panic" => {
                    let raised = call.args.first().map(|raised| self.text_of(raised));
                    self.mark("throw", whole(), raised);
                }
                _ => {}
            }
        } else if let Some("Print" | "Printf" | "Println") = self.member_of("fmt", &call.func) {
            self.mark("console", called(), Some(self.text_of(&call.func)));
        } else if self.member_of("runtime", &call.func) == Some("Breakpoint") {
            self.mark("debugger", whole(), None);
        } else if let Some("Getenv" | "LookupEnv" | "Setenv" | "Unsetenv") =
            self.member_of("os", &call.func)
            && let Some(name) = self.quoted(call.args.first())
        {
            self.mark("process-env", whole(), Some(name));
        }
    }

    /// What stands between the quotes of a text.
    pub(crate) fn quoted(&self, argument: Option<&Expression>) -> Option<&'a str> {
        match argument {
            Some(Expression::BasicLit(literal)) if literal.kind == LitKind::String => {
                let text = self.token(literal.pos);
                text.get(1..text.len().checked_sub(1)?)
            }
            _ => None,
        }
    }
}

/// `client.Build().Send`: what can be said of what is called.
fn called(expression: &Expression) -> Option<Called> {
    match expression {
        Expression::Ident(name) => {
            Some(Called { name: name.name.clone(), at: name.pos, is_method: false })
        }
        Expression::Selector(selector) => {
            let object = object(&selector.x);
            let name = format!("{object}.{}", selector.sel.name);
            Some(Called { name, at: selector.sel.pos, is_method: true })
        }
        // `Map[string](values)`, a function with its types.
        Expression::Index(index) => called(&index.left),
        Expression::IndexList(list) => called(&list.left),
        Expression::Paren(inner) => called(&inner.expr),
        _ => None,
    }
}

fn object(object: &Expression) -> String {
    match object {
        // Only the last name: a long chain would be read again for each call.
        Expression::Call(call) => last_name(&call.func).map(|name| format!("{name}()")),
        // An element of a list has no name.
        Expression::Index(_) | Expression::IndexList(_) => None,
        object => called(object).map(|called| called.name),
    }
    .unwrap_or_else(|| "*".to_owned())
}

/// `Build` of `client.Build`
fn last_name(called: &Expression) -> Option<&str> {
    match called {
        Expression::Ident(name) => Some(&name.name),
        Expression::Selector(selector) => Some(&selector.sel.name),
        Expression::Index(index) => last_name(&index.left),
        Expression::IndexList(list) => last_name(&list.left),
        Expression::Paren(inner) => last_name(&inner.expr),
        _ => None,
    }
}
