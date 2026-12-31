//! Functions, classes, and the names that a module or a class assigns.

use ruff_python_ast::visitor::Visitor;
use ruff_python_ast::{
    Decorator, Expr, Identifier, Parameter, ParameterWithDefault, Stmt, StmtClassDef,
    StmtFunctionDef, UnaryOp,
};
use ruff_text_size::{Ranged, TextRange};

use crate::bound::Bound;
use crate::walk::{AroundKind, Walk};
use crate::{copied, docs};
use codemap_facts::{Base, Function, Param, Symbol};

impl<'a> Walk<'a> {
    pub(crate) fn function(&mut self, function: &'a StmtFunctionDef) {
        self.note_declared(&function.name);
        let is_method = self.innermost().kind == AroundKind::Class;
        let kind =
            if is_method { self.kind_of_method(&function.decorator_list) } else { "function" };
        let doc = self.docstring_of(&function.body);
        let params = params_of(function);
        let shown: Vec<String> =
            params.iter().map(|(sign, one)| format!("{sign}{}", one.name.id)).collect();
        let name = self.text(function.name.range());
        // As for JavaScript, one line is no copy, however long the docstring is.
        let code = docs::without_docstring(&function.body);
        let has_lines = code
            .first()
            .zip(code.last())
            .is_some_and(|(first, last)| self.line(first.start()) < self.last_line(last.range()));
        let (line_start, line_end) = self.lines_of(&function.decorator_list, function.range());
        let symbol = self.add_symbol(Symbol {
            signature: format!("{name}({})", shown.join(", ")),
            doc,
            value_type: self.written_result(function),
            function: Some(Function {
                params: params.len(),
                return_type: function.returns.as_ref().map(|returns| self.text(returns.range())),
                is_async: function.is_async,
                body_hash: has_lines.then(|| copied::body_hash(code)),
                ..Function::default()
            }),
            ..self.symbol(&function.name, kind, (line_start, line_end))
        });
        self.add_params(name, kind, function);
        self.add_decorators(
            symbol,
            if is_method { "method" } else { "function" },
            &function.decorator_list,
        );
        let is_test = self.test(function, (line_start, line_end));

        let checked = self.checked_in(&function.body);
        let typed = self.typed_parameters(function, &checked);
        let scope_kind = if is_method { "method" } else { "function" };
        self.push(AroundKind::Function, scope_kind, name, Some(symbol), (line_start, line_end));
        let is_static =
            function.decorator_list.iter().any(|one| self.parts_of(one).0 == "staticmethod");
        let around = self.here();
        around.is_async = function.is_async;
        around.typed = typed;
        around.checked = checked;
        around.parameters = function.parameters.iter().map(|one| &*one.name().id).collect();
        around.bound = Bound::of_function(
            &function.parameters,
            function.type_params.as_deref(),
            &function.body,
        );
        if is_method && !is_static {
            let first = function.parameters.iter().next().filter(|first| !first.is_variadic());
            around.receiver = first.map(|first| &*first.name().id);
        }
        self.outside(|walk| {
            for decorator in &function.decorator_list {
                walk.decorator(decorator);
            }
            if let Some(params) = &function.type_params {
                walk.visit_type_params(params);
            }
            walk.visit_parameters(&function.parameters);
            if let Some(returns) = &function.returns {
                walk.visit_annotation(returns);
            }
        });
        self.add_typed_names(&function.body);
        self.ask_for_fixtures(function, is_test);
        // A function in a default is over, so nothing is outside any more.
        let was_outside = std::mem::replace(&mut self.is_outside, false);
        self.note_parameters(&function.parameters);
        // `def test_it_loads(): import shop.pay` tests the import.
        let only_imports = is_test
            && function.body.iter().all(|one| {
                matches!(one, Stmt::Import(_) | Stmt::ImportFrom(_))
                    || matches!(one, Stmt::Expr(text) if text.value.is_string_literal_expr())
            });
        self.kept += u32::from(only_imports);
        self.visit_body(&function.body);
        self.kept -= u32::from(only_imports);
        self.is_outside = was_outside;
        let around = self.pop();
        let facts = self.facts.symbols[symbol].function.as_mut().expect("it was just added");
        facts.is_generator = around.is_generator;
        facts.complexity = around.complexity.branches + 1;
        facts.cognitive = around.complexity.cognitive;
        facts.nesting = around.complexity.deepest;
    }

    pub(crate) fn class(&mut self, class: &'a StmtClassDef) {
        self.note_declared(&class.name);
        let doc = self.docstring_of(&class.body);
        let name = self.text(class.name.range());
        let arguments =
            class.arguments.as_ref().map_or("", |arguments| self.text(arguments.range()));
        let range = self.lines_of(&class.decorator_list, class.range());
        let symbol = self.add_symbol(Symbol {
            signature: format!("class {name}{}", on_one_line(arguments)),
            doc,
            class_scope: Some(codemap_text::count(self.facts.scopes.len())),
            ..self.symbol(&class.name, "class", range)
        });
        for base in class.bases() {
            self.add_base(symbol, base);
        }
        self.add_decorators(symbol, "class", &class.decorator_list);
        let suite = self.test_class(class, range);

        self.push(AroundKind::Class, "class", name, Some(symbol), range);
        self.here().suite = suite;
        self.here().bound = Bound::of(&class.body);
        if let Some(params) = &class.type_params {
            self.here().bound.take_type_params(params);
        }
        self.outside(|walk| {
            for decorator in &class.decorator_list {
                walk.decorator(decorator);
            }
            if let Some(params) = &class.type_params {
                walk.visit_type_params(params);
            }
            if let Some(arguments) = &class.arguments {
                walk.visit_arguments(arguments);
            }
        });
        self.here().typed = self.typed_members(class);
        self.note_values(&class.body);
        self.fixtures_of_class(class);
        for statement in &class.body {
            self.visit_stmt(statement);
            if self.places.is_some() {
                self.here().bound_so_far.push(Bound::of(std::slice::from_ref(statement)));
            }
        }
        self.pop();
    }

    /// The names that a module or a class assigns. Those in a function are its
    /// own business.
    pub(crate) fn declare(&mut self, statement: &'a Stmt) {
        self.remember_folder(statement);
        if self.innermost().kind == AroundKind::Function {
            return;
        }
        match statement {
            Stmt::Assign(assign) => {
                for target in &assign.targets {
                    self.test_plugins(self.text(target.range()), &assign.value);
                    self.declare_target(target, Some(&assign.value), None, statement.range());
                }
            }
            Stmt::AnnAssign(assign) => {
                let value = assign.value.as_deref();
                self.declare_target(
                    &assign.target,
                    value,
                    Some(&assign.annotation),
                    statement.range(),
                );
            }
            Stmt::TypeAlias(alias) => {
                if let Expr::Name(name) = &*alias.name {
                    self.declare_name(name.range(), "type", None, None, statement.range());
                }
            }
            _ => {}
        }
    }

    fn declare_target(
        &mut self,
        target: &'a Expr,
        value: Option<&'a Expr>,
        annotation: Option<&'a Expr>,
        statement: TextRange,
    ) {
        match target {
            Expr::Name(name) => {
                let is_in_class = self.innermost().kind == AroundKind::Class;
                let is_final =
                    annotation.is_some_and(|one| self.text(one.range()).contains("Final"));
                let kind = if is_in_class {
                    "property"
                } else if is_final || is_constant(self.text(name.range())) {
                    "const"
                } else {
                    "var"
                };
                self.declare_name(name.range(), kind, value, annotation, statement);
            }
            Expr::Tuple(tuple) => {
                for one in &tuple.elts {
                    self.declare_target(one, None, None, statement);
                }
            }
            Expr::List(list) => {
                for one in &list.elts {
                    self.declare_target(one, None, None, statement);
                }
            }
            Expr::Starred(starred) => self.declare_target(&starred.value, None, None, statement),
            _ => {}
        }
    }

    fn declare_name(
        &mut self,
        range: TextRange,
        kind: &'static str,
        value: Option<&'a Expr>,
        annotation: Option<&'a Expr>,
        statement: TextRange,
    ) {
        let name = self.text(range);
        if !self.here().constants.insert(name) {
            return;
        }
        let written = match (annotation, value) {
            (Some(annotation), _) => self.written_type(annotation),
            (None, Some(value)) if self.innermost().values.contains(&name) => {
                self.type_of_value(value).filter(|typed| typed.way.says_more())
            }
            _ => None,
        };
        let value_type = written.and_then(|typed| typed.way.to_json());
        let annotation =
            annotation.map_or_else(String::new, |one| format!(": {}", self.text(one.range())));
        let lines = (self.line(statement.start()), self.last_line(statement));
        let (name_at, name_end) = self.columns(range);
        let symbol = Symbol {
            signature: on_one_line(&format!("{name}{annotation}")),
            value: value.and_then(|value| self.plain_value(value)),
            value_type,
            name,
            name_at,
            name_end,
            ..self.empty_symbol(kind, lines)
        };
        self.add_symbol(symbol);
    }

    fn plain_value(&self, value: &Expr) -> Option<String> {
        match value {
            Expr::StringLiteral(text) => Some(text.value.to_str().to_owned()),
            Expr::NumberLiteral(_) | Expr::BooleanLiteral(_) | Expr::NoneLiteral(_) => {
                Some(self.text(value.range()).to_owned())
            }
            Expr::UnaryOp(unary)
                if unary.op == UnaryOp::USub && unary.operand.is_number_literal_expr() =>
            {
                Some(self.text(value.range()).to_owned())
            }
            _ => None,
        }
    }

    fn symbol(&self, name: &Identifier, kind: &'static str, lines: (u32, u32)) -> Symbol<'a> {
        let (name_at, name_end) = self.columns(name.range());
        Symbol {
            name: self.text(name.range()),
            name_at,
            name_end,
            ..self.empty_symbol(kind, lines)
        }
    }

    fn empty_symbol(&self, kind: &'static str, (line_start, line_end): (u32, u32)) -> Symbol<'a> {
        let around = self.innermost();
        Symbol {
            name: "",
            kind,
            line_start,
            line_end,
            signature: String::new(),
            doc: None,
            value: None,
            value_type: None,
            parent: (around.kind != AroundKind::Module).then_some(around.name),
            name_at: codemap_text::Position { line: 0, column: 0 },
            name_end: 0,
            scope: around.scope,
            class_scope: (around.kind == AroundKind::Class).then_some(around.scope),
            is_public: false,
            return_type: None,
            function: None,
        }
    }

    fn add_symbol(&mut self, symbol: Symbol<'a>) -> usize {
        self.facts.symbols.push(symbol);
        self.facts.symbols.len() - 1
    }

    /// From the first decorator to the last line of code.
    fn lines_of(&self, decorators: &[Decorator], range: TextRange) -> (u32, u32) {
        let start =
            decorators.first().map_or_else(|| range.start(), Ranged::start).min(range.start());
        (self.line(start), self.last_line(range))
    }

    /// `@property` makes a method that is read like a value.
    fn kind_of_method(&self, decorators: &[Decorator]) -> &'static str {
        for decorator in decorators {
            let (name, _) = self.parts_of(decorator);
            match name.rsplit('.').next().unwrap_or(name) {
                "property" | "cached_property" | "abstractproperty" => return "getter",
                "getter" if name.contains('.') => return "getter",
                "setter" if name.contains('.') => return "setter",
                _ => {}
            }
        }
        "method"
    }

    fn add_decorators(
        &mut self,
        symbol: usize,
        target_kind: &'static str,
        decorators: &[Decorator],
    ) {
        let is_accessor = matches!(self.facts.symbols[symbol].kind, "getter" | "setter");
        let target_kind = if is_accessor { "accessor" } else { target_kind };
        for decorator in decorators {
            let (name, args) = self.parts_of(decorator);
            let at = self.columns(decorator.range()).0;
            self.facts.decorators.push(codemap_facts::Decorator {
                symbol,
                target_kind,
                name,
                at,
                args,
            });
        }
    }

    /// `app.get` and `"/users"` of `@app.get("/users")`.
    pub(crate) fn parts_of(&self, decorator: &Decorator) -> (&'a str, Option<&'a str>) {
        match &decorator.expression {
            Expr::Call(call) => {
                let args = self.text(call.arguments.range());
                let inner = args.strip_prefix('(').and_then(|args| args.strip_suffix(')'));
                (self.text(call.func.range()), Some(inner.unwrap_or(args).trim_ascii()))
            }
            name => (self.text(name.range()), None),
        }
    }

    fn add_base(&mut self, class: usize, base: &'a Expr) {
        let (base, type_args) = match base {
            Expr::Subscript(generic) => (&*generic.value, Some(self.text(generic.slice.range()))),
            base => (base, None),
        };
        let (name, qualified) = match base {
            Expr::Name(name) => (self.text(name.range()), None),
            Expr::Attribute(attribute) => {
                (self.text(attribute.attr.range()), Some(self.text(base.range())))
            }
            // `class A(make_base())` has no name to look for.
            _ => return,
        };
        self.facts.bases.push(Base { class, relation: "extends", name, qualified, type_args });
    }

    fn add_params(&mut self, name: &'a str, kind: &'static str, function: &'a StmtFunctionDef) {
        let all = &function.parameters;
        let with_default = all.posonlyargs.iter().chain(&all.args).chain(&all.kwonlyargs);
        let defaults: Vec<(TextRange, &Expr)> = with_default
            .filter_map(|one| Some((one.parameter.name.range(), one.default.as_deref()?)))
            .collect();
        for (position, (sign, param)) in params_of(function).into_iter().enumerate() {
            let default = defaults.iter().find(|(at, _)| *at == param.name.range());
            let (at, end) = self.columns(param.name.range());
            self.facts.params.push(Param {
                function: name,
                function_kind: kind,
                position,
                name: self.text(param.name.range()),
                annotation: param.annotation.as_ref().map(|one| self.text(one.range())),
                default: default.map(|(_, value)| self.text(value.range())),
                is_rest: !sign.is_empty(),
                at,
                end,
            });
        }
    }
}

/// In the order in which they are written, with `*` or `**` before the name.
fn params_of(function: &StmtFunctionDef) -> Vec<(&'static str, &Parameter)> {
    fn plain(one: &ParameterWithDefault) -> (&'static str, &Parameter) {
        ("", &one.parameter)
    }

    let all = &function.parameters;
    let mut params: Vec<_> = all.posonlyargs.iter().chain(&all.args).map(plain).collect();
    params.extend(all.vararg.iter().map(|one| ("*", &**one)));
    params.extend(all.kwonlyargs.iter().map(plain));
    params.extend(all.kwarg.iter().map(|one| ("**", &**one)));
    params
}

/// `MAX_SIZE`, by the convention of the language.
fn is_constant(name: &str) -> bool {
    name.contains(|c: char| c.is_alphabetic()) && !name.contains(char::is_lowercase)
}

/// Each run of spaces and line breaks becomes one space.
fn on_one_line(text: &str) -> String {
    if !text.contains(['\n', '\r', '\t']) {
        return text.to_owned();
    }
    text.split_ascii_whitespace().collect::<Vec<_>>().join(" ")
}
