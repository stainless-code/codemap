//! What a test asks pytest for: `def test_get(client)` gets what the function
//! `client` returns, although nothing in the code calls it.
//! <https://docs.pytest.org/en/stable/explanation/fixtures.html>

use ruff_python_ast::{Decorator, Expr, ExprCall, StmtClassDef, StmtFunctionDef};
use ruff_text_size::{Ranged, TextRange, TextSize};

use crate::walk::{AroundKind, Walk};
use codemap_facts::{Call, DynamicImport};

impl<'a> Walk<'a> {
    /// The function is the innermost thing around. `is_test` is one of pytest.
    pub(crate) fn ask_for_fixtures(&mut self, function: &'a StmtFunctionDef, is_test: bool) {
        let decorators = &function.decorator_list;
        let is_fixture = decorators.iter().any(|one| last_name(&one.expression) == "fixture");
        if !is_test && !is_fixture {
            return;
        }
        let class = self.around.iter().rev().nth(1).filter(|one| one.kind == AroundKind::Class);
        let mut given = given_names(decorators);
        given.extend(class.iter().flat_map(|class| &class.given));
        let is_static = decorators.iter().any(|one| last_name(&one.expression) == "staticmethod");
        let has_object = class.is_some() && !is_static;
        let parameters = &function.parameters;
        let in_order = parameters.posonlyargs.iter().chain(&parameters.args);
        let patched = decorators.iter().filter(|one| is_patch_with_object(&one.expression)).count();
        let asked: Vec<TextRange> = in_order
            .skip(usize::from(has_object) + patched)
            .chain(&parameters.kwonlyargs)
            .filter(|one| one.default.is_none())
            .filter(|one| !given.contains(&&*one.parameter.name.id))
            .map(|one| one.parameter.name.range())
            .collect();
        for name in asked {
            self.ask_for_fixture(name);
        }
        self.use_fixtures(decorators);
    }

    /// `@pytest.mark.usefixtures("db")` of a class counts for all its tests.
    pub(crate) fn fixtures_of_class(&mut self, class: &'a StmtClassDef) {
        self.here().given = given_names(&class.decorator_list);
        self.use_fixtures(&class.decorator_list);
    }

    /// `pytest_plugins = ["tests.shared"]` loads modules, and gives their fixtures to
    /// all tests.
    pub(crate) fn test_plugins(&mut self, name: &str, value: &'a Expr) {
        if name != "pytest_plugins" || self.innermost().kind != AroundKind::Module {
            return;
        }
        let modules = match value {
            Expr::List(list) => &*list.elts,
            Expr::Tuple(tuple) => &*tuple.elts,
            one => std::slice::from_ref(one),
        };
        for module in modules.iter().filter(|module| module.is_string_literal_expr()) {
            self.facts.dynamic_imports.push(DynamicImport {
                at: self.columns(module.range()).0,
                source: self.inside_quotes(module.range()),
                is_literal: true,
                in_async: false,
                scope: 0,
            });
        }
    }

    fn use_fixtures(&mut self, decorators: &'a [Decorator]) {
        for call in decorators.iter().filter_map(|one| one.expression.as_call_expr()) {
            if last_name(&call.func) == "usefixtures" {
                for name in &call.arguments.args {
                    if name.is_string_literal_expr() {
                        let quoted = name.range();
                        let written = self.text(quoted);
                        let text = self.inside_quotes(quoted);
                        let start = written.find(text).unwrap_or_default();
                        let start = quoted.start() + TextSize::of(&written[..start]);
                        self.ask_for_fixture(TextRange::at(start, TextSize::of(text)));
                    }
                }
            }
        }
    }

    fn ask_for_fixture(&mut self, name: TextRange) {
        let (at, end) = self.columns(name);
        let class = self.around.iter().rev().find(|one| one.kind == AroundKind::Class);
        let own_class = class.map(|class| class.scope);
        let around = self.innermost();
        let call = Call {
            caller: around.symbol,
            caller_name: around.name,
            caller_path: self.path(),
            callee: self.text(name).to_owned(),
            own_class,
            at,
            end,
            args: None,
            is_method: false,
            scope: Some(around.scope),
            receiver: None,
            is_fixture: true,
        };
        self.facts.calls.push(call);
    }
}

/// `patch` of `mock.patch(…)`
fn last_name(expression: &Expr) -> &str {
    match expression {
        Expr::Call(call) => last_name(&call.func),
        Expr::Attribute(attribute) => &attribute.attr.id,
        Expr::Name(name) => &name.id,
        _ => "",
    }
}

/// `@pytest.mark.parametrize("a, b", …)` gives values to `a` and `b` itself.
fn given_names(decorators: &[Decorator]) -> Vec<&str> {
    let calls = decorators.iter().filter_map(|one| one.expression.as_call_expr());
    calls.filter(|call| last_name(&call.func) == "parametrize").flat_map(names_given_by).collect()
}

fn names_given_by(call: &ExprCall) -> Vec<&str> {
    let mut names = Vec::new();
    if let Some(argument) = call.arguments.find_argument_value("argnames", 0) {
        add_names(argument, &mut names);
    }
    // These go to a fixture, which makes the value.
    match call.arguments.find_argument_value("indirect", 2) {
        Some(Expr::BooleanLiteral(all)) if all.value => names.clear(),
        Some(some) => {
            let mut indirect = Vec::new();
            add_names(some, &mut indirect);
            names.retain(|name| !indirect.contains(name));
        }
        None => {}
    }
    names
}

fn add_names<'a>(names: &'a Expr, found: &mut Vec<&'a str>) {
    match names {
        Expr::StringLiteral(text) => {
            found.extend(text.value.to_str().split(',').map(str::trim_ascii));
        }
        Expr::List(list) => list.elts.iter().for_each(|one| add_names(one, found)),
        Expr::Tuple(tuple) => tuple.elts.iter().for_each(|one| add_names(one, found)),
        _ => {}
    }
}

/// `@patch("app.send")` adds an argument, `@patch("app.send", fake)` doesn't.
fn is_patch_with_object(decorator: &Expr) -> bool {
    let Expr::Call(call) = decorator else { return false };
    let place_of_new = match last_name(&call.func) {
        "patch" => 1,
        "object" if matches!(&*call.func, Expr::Attribute(one) if last_name(&one.value) == "patch") => {
            2
        }
        _ => return false,
    };
    call.arguments.find_argument_value("new", place_of_new).is_none()
}
