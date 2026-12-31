//! What a test asks pytest for: `def test_get(client)` gets what the function
//! `client` returns, although nothing in the code calls it.
//! <https://docs.pytest.org/en/stable/explanation/fixtures.html>

use ruff_python_ast::{Decorator, Expr, ExprCall, StmtClassDef, StmtFunctionDef};
use ruff_text_size::{Ranged, TextRange};

use crate::walk::{AroundKind, Walk};
use codemap_facts::Call;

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
        self.use_fixtures(decorators.iter().map(|one| &one.expression));
    }

    /// `request.getfixturevalue("db")`
    pub(crate) fn get_fixture(&mut self, call: &'a ExprCall) {
        if matches!(&*call.func, Expr::Attribute(method) if method.attr.id == "getfixturevalue")
            && let Some(Expr::StringLiteral(name)) =
                call.arguments.find_argument_value("argname", 0)
        {
            self.ask_for_fixture(self.place_in_quotes(name));
        }
    }

    /// `@pytest.mark.usefixtures("db")` of a class counts for all its tests.
    pub(crate) fn fixtures_of_class(&mut self, class: &'a StmtClassDef) {
        self.here().given = given_names(&class.decorator_list);
        self.use_fixtures(class.decorator_list.iter().map(|one| &one.expression));
    }

    /// `pytest_plugins = ["tests.shared"]` loads modules, and gives their fixtures to
    /// all tests.
    pub(crate) fn test_plugins(&mut self, name: &str, value: &'a Expr) {
        let modules = match value {
            Expr::List(list) => &*list.elts,
            Expr::Tuple(tuple) => &*tuple.elts,
            one => std::slice::from_ref(one),
        };
        // `pytestmark = pytest.mark.usefixtures("db")` counts for the whole file or class.
        if name == "pytestmark" {
            self.use_fixtures(modules);
        }
        if name != "pytest_plugins" || self.innermost().kind != AroundKind::Module {
            return;
        }
        for module in modules.iter().filter(|module| module.is_string_literal_expr()) {
            self.load(module.range(), self.inside_quotes(module.range()).into(), true);
        }
    }

    fn use_fixtures(&mut self, marks: impl IntoIterator<Item = &'a Expr>) {
        for call in marks.into_iter().filter_map(Expr::as_call_expr) {
            if last_name(&call.func) == "usefixtures" {
                for name in call.arguments.args.iter().filter_map(Expr::as_string_literal_expr) {
                    self.ask_for_fixture(self.place_in_quotes(name));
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
            caller_name: around.symbol.map_or("<module>", |_| around.name),
            caller_path: self.path(),
            callee: self.text(name).to_owned(),
            own_class,
            at,
            end,
            args: None,
            is_method: false,
            scope: Some(around.scope),
            receiver: None,
            is_constructor: false,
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
