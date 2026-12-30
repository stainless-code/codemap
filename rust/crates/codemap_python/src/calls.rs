//! Who calls what, by the names in the code, and calls that say something by
//! themselves.

use std::borrow::Cow;

use codemap_text::js;
use ruff_python_ast::{Expr, ExprAwait, ExprCall, ExprSubscript, StmtRaise};
use ruff_text_size::Ranged;

use crate::facts::{Await, Call, DynamicImport};
use crate::walk::Walk;

const LONGEST_RAISED_TEXT: u32 = 200;

impl<'a> Walk<'a> {
    pub(crate) fn call(&mut self, call: &'a ExprCall) {
        self.mark_call(call);
        let Some(callee) = self.name_of(&call.func) else { return };
        let named = match &*call.func {
            Expr::Attribute(attribute) => attribute.attr.range(),
            func => func.range(),
        };
        let (at, end) = self.columns(named);
        let arguments = &call.arguments;
        let is_spread = arguments.args.iter().any(Expr::is_starred_expr)
            || arguments.keywords.iter().any(|keyword| keyword.arg.is_none());
        let around = self.innermost();
        let call = Call {
            caller: around.symbol,
            caller_name: around.symbol.map_or("<module>", |_| around.name),
            caller_path: self.path(),
            callee,
            at,
            end,
            args: (!is_spread).then(|| arguments.args.len() + arguments.keywords.len()),
            is_method: call.func.is_attribute_expr(),
            scope: around.scope,
        };
        self.facts.calls.push(call);
    }

    /// `client.build().send`: what can be said of what is called.
    fn name_of(&self, called: &Expr) -> Option<String> {
        match called {
            Expr::Name(name) => Some(self.text(name.range()).to_owned()),
            Expr::Attribute(attribute) => {
                let object = self.name_of(&attribute.value).unwrap_or_else(|| "*".to_owned());
                Some(format!("{object}.{}", self.text(attribute.attr.range())))
            }
            Expr::Call(call) => {
                let name = self.name_of(&call.func).unwrap_or_else(|| "*".to_owned());
                Some(format!("{}()", name.rsplit('.').next().unwrap_or("*")))
            }
            _ => None,
        }
    }

    pub(crate) fn waits_for(&mut self, waiting: &'a ExprAwait) {
        let callee = match &*waiting.value {
            Expr::Call(call) => self.name_of(&call.func),
            _ => None,
        };
        let waiting = Await {
            caller_path: self.path(),
            expression: self.text(waiting.value.range()),
            callee,
            at: self.columns(waiting.range()).0,
            in_loop: self.is_in_loop(),
            in_try: self.is_in_try(),
            scope: self.innermost().scope,
        };
        self.facts.awaits.push(waiting);
    }

    fn mark_call(&mut self, call: &'a ExprCall) {
        let callee = self.text(call.func.range());
        match callee {
            "print" => self.mark("console", call.func.range(), Some("print")),
            "breakpoint" | "pdb.set_trace" | "ipdb.set_trace" => {
                self.mark("debugger", call.range(), None);
            }
            "os.getenv"
            | "getenv"
            | "os.environ.get"
            | "environ.get"
            | "os.environ.pop"
            | "environ.pop"
            | "os.environ.setdefault"
            | "environ.setdefault" => {
                if let Some(Expr::StringLiteral(name)) = call.arguments.args.first() {
                    let name = self.inside_quotes(name.range());
                    self.mark("process-env", call.range(), Some(name));
                }
            }
            "importlib.import_module" | "import_module" | "__import__" => {
                let Some(source) = call.arguments.args.first() else { return };
                let is_literal = source.is_string_literal_expr();
                let source = if is_literal {
                    self.inside_quotes(source.range())
                } else {
                    self.text(source.range())
                };
                let around = self.innermost();
                let import = DynamicImport {
                    at: self.columns(call.range()).0,
                    source,
                    is_literal,
                    in_async: around.is_async,
                    scope: around.scope,
                };
                self.facts.dynamic_imports.push(import);
            }
            _ => {}
        }
    }

    /// `os.environ["HOME"]`
    pub(crate) fn mark_environment(&mut self, subscript: &'a ExprSubscript) {
        let object = self.text(subscript.value.range());
        if let ("os.environ" | "environ", Expr::StringLiteral(name)) = (object, &*subscript.slice) {
            let name = self.inside_quotes(name.range());
            self.mark("process-env", subscript.range(), Some(name));
        }
    }

    pub(crate) fn mark_raise(&mut self, raise: &'a StmtRaise) {
        let raised = raise.exc.as_ref().map(|raised| self.text(raised.range()));
        let raised = raised.map(|text| match js::utf16_len(text) {
            0..=LONGEST_RAISED_TEXT => Cow::Borrowed(text),
            _ => Cow::Owned(format!("{}...", js::first_units(text, LONGEST_RAISED_TEXT - 3))),
        });
        self.mark_with("throw", raise.range(), raised);
    }

    /// Names of variables and modules have nothing in them that needs a `\`.
    fn inside_quotes(&self, literal: ruff_text_size::TextRange) -> &'a str {
        let text = self.text(literal);
        text.trim_start_matches(|c: char| c.is_ascii_alphabetic()).trim_matches(['"', '\''])
    }
}
