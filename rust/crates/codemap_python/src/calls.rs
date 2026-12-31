//! Who calls what, by the names in the code, and calls that say something by
//! themselves.

use std::borrow::Cow;

use codemap_text::js;
use ruff_python_ast::visitor::Visitor;
use ruff_python_ast::{
    Decorator, Expr, ExprAwait, ExprCall, ExprStringLiteral, ExprSubscript, StmtRaise,
};
use ruff_text_size::{Ranged, TextRange, TextSize};

use crate::names::Search;
use crate::walk::Walk;
use codemap_facts::{Await, Call, DynamicImport};

const LONGEST_RAISED_TEXT: u32 = 200;

impl<'a> Walk<'a> {
    pub(crate) fn call(&mut self, call: &'a ExprCall) {
        self.mark_call(call);
        self.take_member(call);
        self.search_path(call);
        let arguments = &call.arguments;
        let is_spread = arguments.args.iter().any(Expr::is_starred_expr)
            || arguments.keywords.iter().any(|keyword| keyword.arg.is_none());
        let args = (!is_spread).then(|| arguments.args.len() + arguments.keywords.len());
        self.push_call(&call.func, args);
    }

    /// `@cached` calls `cached` with the function below it, and `@cached()` calls
    /// what it gets. The function that has the decorator depends on both.
    pub(crate) fn decorator(&mut self, decorator: &'a Decorator) {
        let called = &decorator.expression;
        let is_syntax = called
            .as_name_expr()
            .is_some_and(|name| matches!(&*name.id, "property" | "staticmethod" | "classmethod"));
        if !called.is_call_expr() && !is_syntax {
            self.push_call(called, Some(1));
        }
        self.visit_expr(called);
    }

    fn push_call(&mut self, called: &'a Expr, args: Option<usize>) {
        if let Some(name) = self.own_name(called) {
            let (at, end) = self.columns(name);
            let around = self.innermost();
            self.facts.calls.push(Call {
                caller: around.symbol,
                caller_name: around.symbol.map_or("<module>", |_| around.name),
                caller_path: self.path(),
                callee: self.text(name).to_owned(),
                own_class: None,
                at,
                end,
                args,
                is_method: false,
                scope: Some(0),
                receiver: None,
                is_constructor: false,
                is_fixture: false,
            });
            return;
        }
        let Some(callee) = self.name_of(called) else { return };
        let named = match called {
            Expr::Attribute(attribute) => attribute.attr.range(),
            called => called.range(),
        };
        let (at, end) = self.columns(named);
        let first = callee.split('.').next().unwrap_or(&callee);
        let own_class =
            if first == "super()" { self.class_around() } else { self.class_of_own_object(first) };
        let scope = match self.search(first.trim_end_matches("()")) {
            Search::From(scope) => Some(scope),
            Search::Variable => None,
        };
        let way = self.way_to_object(called);
        let (receiver, scope) = way.map_or((None, scope), |(way, from)| (Some(way), Some(from)));
        let around = self.innermost();
        let call = Call {
            caller: around.symbol,
            caller_name: around.symbol.map_or("<module>", |_| around.name),
            caller_path: self.path(),
            own_class,
            at,
            end,
            args,
            is_method: called.is_attribute_expr(),
            scope,
            callee,
            receiver,
            is_constructor: false,
            is_fixture: false,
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

    /// `setattr(api, "send", fake)` and `patch.object(api, "send")` use `send`, and
    /// don't hand on all of `api`.
    fn take_member(&mut self, call: &'a ExprCall) {
        let name = match &*call.func {
            Expr::Name(name) => &*name.id,
            Expr::Attribute(attribute) => &*attribute.attr.id,
            _ => return,
        };
        if !matches!(name, "object" | "setattr" | "getattr" | "hasattr" | "delattr") {
            return;
        }
        if let [object, Expr::StringLiteral(member), ..] = &*call.arguments.args {
            self.taken.insert(object.start(), self.inside_quotes(member.range()));
        }
    }

    fn mark_call(&mut self, call: &'a ExprCall) {
        let callee = self.text(call.func.range());
        match callee {
            "print" => self.mark("console", call.func.range(), Some("print")),
            "breakpoint" | "pdb.set_trace" | "ipdb.set_trace" => {
                self.mark("debugger", call.range(), None);
            }
            _ if self.reads_environment(callee) => {
                if let Some(Expr::StringLiteral(name)) = call.arguments.args.first() {
                    let name = self.inside_quotes(name.range());
                    self.mark("process-env", call.range(), Some(name));
                }
            }
            "importlib.import_module"
            | "import_module"
            | "__import__"
            | "runpy.run_module"
            | "run_module" => {
                let Some(source) = call.arguments.args.first() else { return };
                let is_literal = source.is_string_literal_expr();
                let package = match call.arguments.find_argument_value("package", 1) {
                    Some(Expr::StringLiteral(package)) if callee.ends_with("import_module") => {
                        Some(self.inside_quotes(package.range()))
                    }
                    _ => None,
                };
                let written = self.text(source.range());
                let source = match (is_literal, package) {
                    (true, Some(package)) if written[1..].starts_with('.') => {
                        format!("{package}{}", self.inside_quotes(source.range())).into()
                    }
                    (true, _) => self.inside_quotes(source.range()).into(),
                    // The name comes behind the package, `f".{name}"` with its own dot.
                    (false, Some(package)) => {
                        let has_dot = written.trim_start_matches(['f', '"', '\'']).starts_with('.');
                        let dot = if has_dot { "" } else { "." };
                        format!("\"{package}{dot}\" + {written}").into()
                    }
                    (false, None) => written.into(),
                };
                self.load(call.range(), source, is_literal);
            }
            "exec" | "eval" => self.run_text(call),
            // `cProfile.run("work()")` runs its text in the file that starts it.
            "cProfile.run" | "profile.run" => {
                if let Some(Expr::StringLiteral(text)) = call.arguments.args.first()
                    && text.value.iter().count() == 1
                {
                    self.names_in_text(text);
                }
            }
            // `cast("Store", value)` names a type.
            "cast" | "typing.cast" | "t.cast" => {
                call.arguments.args.first().into_iter().for_each(|one| self.quoted_types(one));
            }
            "TypeVar" | "typing.TypeVar" | "t.TypeVar" => {
                let bound = call.arguments.find_keyword("bound").map(|keyword| &keyword.value);
                let all = call.arguments.args.iter().skip(1).chain(bound);
                all.for_each(|one| self.quoted_types(one));
            }
            "NewType" | "typing.NewType" | "t.NewType" => {
                call.arguments.args.get(1).into_iter().for_each(|one| self.quoted_types(one));
            }
            _ => self.load_by_place(call),
        }
    }

    pub(crate) fn load(&mut self, at: TextRange, source: Cow<'a, str>, is_literal: bool) {
        let at = self.columns(at).0;
        let around = self.innermost();
        let (in_async, scope) = (around.is_async, around.scope);
        let import = {
            let kind = if is_literal { "literal" } else { "expression" };
            DynamicImport { at, source, kind, in_async, scope }
        };
        self.facts.dynamic_imports.push(import);
    }

    fn reads_environment(&self, callee: &str) -> bool {
        matches!(
            self.of_os(callee),
            Some("getenv" | "environ.get" | "environ.pop" | "environ.setdefault")
        )
    }

    /// `environ.get` for `os.environ.get`, and for `environ.get` after `from os
    /// import environ`. In a web server, `environ` is often the request.
    fn of_os<'n>(&self, name: &'n str) -> Option<&'n str> {
        if let Some(name) = name.strip_prefix("os.") {
            return Some(name);
        }
        let first = name.split('.').next()?;
        let is_of_os = matches!(first, "environ" | "getenv")
            && self.facts.names.iter().any(|imported| {
                imported.local == first && self.facts.imports[imported.import].source == "os"
            });
        is_of_os.then_some(name)
    }

    /// `os.environ["HOME"]`
    pub(crate) fn mark_environment(&mut self, subscript: &'a ExprSubscript) {
        let is_environment = self.of_os(self.text(subscript.value.range())) == Some("environ");
        if let (true, Expr::StringLiteral(name)) = (is_environment, &*subscript.slice) {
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

    /// The place of what stands in the quotes, if it is a plain text.
    pub(crate) fn place_in_quotes(&self, literal: &ExprStringLiteral) -> TextRange {
        let written = self.text(literal.range());
        let text = self.inside_quotes(literal.range());
        let start = written.find(text).unwrap_or_default();
        TextRange::at(literal.start() + TextSize::of(&written[..start]), TextSize::of(text))
    }

    /// Names of variables and modules have nothing in them that needs a `\`.
    pub(crate) fn inside_quotes(&self, literal: TextRange) -> &'a str {
        let text = self.text(literal);
        text.trim_start_matches(|c: char| c.is_ascii_alphabetic()).trim_matches(['"', '\''])
    }
}
