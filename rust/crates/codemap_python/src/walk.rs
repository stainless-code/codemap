//! Goes through a file once and writes down what it finds.

use std::borrow::Cow;

use codemap_text::{Lines, Position};
use ruff_python_ast::visitor::{Visitor, walk_expr, walk_pattern, walk_stmt, walk_type_param};
use ruff_python_ast::{
    Alias, Comprehension, ElifElseClause, ExceptHandler, Expr, ExprBoolOp, ExprIf, ExprLambda,
    MatchCase, Pattern, Stmt, StmtIf, StmtTry, TypeParam, WithItem,
};
use ruff_text_size::{Ranged, TextRange, TextSize};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::bound::Bound;
use crate::complexity::Complexity;
use crate::docs::docstring;
use crate::effects::has_effects;
use crate::imports::Modules;
use crate::names::is_literal;
use crate::tests::{Tests, is_test_file};
use crate::uses::{Places, names_of_outer_scopes};
use crate::written::Typed;
use codemap_facts::{Facts, RuntimeMarker, Scope, Try};

/// The module, a class or a function around the walk.
pub(crate) struct Around<'a> {
    pub(crate) kind: AroundKind,
    pub(crate) name: &'a str,
    pub(crate) scope: u32,
    /// Nothing for the module.
    pub(crate) symbol: Option<usize>,
    pub(crate) complexity: Complexity,
    pub(crate) is_async: bool,
    pub(crate) is_generator: bool,
    loops: u32,
    tries: u32,
    /// A name that is assigned twice is one symbol.
    pub(crate) constants: FxHashSet<&'a str>,
    /// The class with tests that this is.
    pub(crate) suite: Option<usize>,
    pub(crate) bound: Bound<'a>,
    /// What the statements of a class so far have bound.
    pub(crate) bound_so_far: Vec<Bound<'a>>,
    /// Of the lambdas and comprehensions that are open.
    pub(crate) inner: Vec<Bound<'a>>,
    /// The parameter of a method that holds its object: `self`, or `cls`.
    pub(crate) receiver: Option<&'a str>,
    /// The names in it whose type is known. Those of a class are the attributes that its
    /// methods give to `self`, and only its own methods use them.
    pub(crate) typed: Vec<(&'a str, Typed)>,
    pub(crate) parameters: Vec<&'a str>,
    /// Names of a module or a class that get only one value.
    pub(crate) values: Vec<&'a str>,
    /// `store` and `self.item`, if the function asks `isinstance` about them.
    pub(crate) checked: Vec<&'a str>,
    /// Parameters of its tests that `parametrize` gives a value.
    pub(crate) given: Vec<&'a str>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum AroundKind {
    Module,
    Class,
    Function,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileKind {
    /// The `__init__.py` of a package.
    Package,
    Test,
    Other,
}

impl FileKind {
    fn of(path: &str, modules: &dyn Modules) -> Self {
        if path.rsplit('/').next().is_some_and(|name| name.starts_with("__init__.")) {
            Self::Package
        } else if is_test_file(path) || modules.is_test_file() {
            Self::Test
        } else {
            Self::Other
        }
    }
}

#[expect(clippy::struct_excessive_bools, reason = "each one says where the walk is")]
pub(crate) struct Walk<'a> {
    pub(crate) source: &'a str,
    pub(crate) path: &'a str,
    pub(crate) lines: &'a Lines,
    pub(crate) facts: Facts<'a>,
    pub(crate) docstrings: Vec<TextRange>,
    /// The innermost last. The module is always there.
    pub(crate) around: Vec<Around<'a>>,
    /// Below `if TYPE_CHECKING:`
    pub(crate) is_type_checking: bool,
    /// In a decorator, a default or an annotation of the innermost function, which
    /// belong to the scope around it.
    pub(crate) is_outside: bool,
    /// The name that the class around binds for the first time in this statement.
    pub(crate) new_member: Option<&'a str>,
    pub(crate) is_annotation: bool,
    /// How many reasons there are to keep an import here that nothing uses: each `with`
    /// around it that waits for an error, and a `# flake8: noqa` for the whole file.
    pub(crate) kept: u32,
    /// The words in the examples of its docstrings, which `doctest` runs with the names
    /// of the file.
    examples: FxHashSet<&'a str>,
    /// Modules that `import a.b` binds on the way, and that the code uses.
    /// Each with its import.
    pub(crate) parents: FxHashMap<&'a str, usize>,
    /// Names of the module that hold a folder of the project.
    pub(crate) folders: FxHashMap<&'a str, Vec<&'a str>>,
    /// Where an object stands of which a function takes this member by its name.
    pub(crate) taken: FxHashMap<TextSize, &'a str>,
    pub(crate) modules: &'a dyn Modules,
    /// Only if somebody asks for them.
    pub(crate) places: Option<Places>,
    /// How many lambdas are open.
    pub(crate) lambdas: u32,
    /// In a type that stands in quotes.
    pub(crate) is_quoted: bool,
    pub(crate) tests: Tests,
    pub(crate) file: FileKind,
}

impl<'a> Walk<'a> {
    pub(crate) fn new(
        source: &'a str,
        path: &'a str,
        lines: &'a Lines,
        modules: &'a dyn Modules,
    ) -> Self {
        let mut walk = Self {
            source,
            path,
            lines,
            facts: Facts::default(),
            docstrings: Vec::new(),
            around: Vec::new(),
            is_type_checking: false,
            is_outside: false,
            new_member: None,
            is_annotation: false,
            kept: u32::from(says_that_imports_stay(source)),
            examples: words_in_examples(source),
            parents: FxHashMap::default(),
            taken: FxHashMap::default(),
            folders: FxHashMap::default(),
            modules,
            places: None,
            lambdas: 0,
            is_quoted: false,
            tests: Tests::default(),
            file: FileKind::of(path, modules),
        };
        walk.push(AroundKind::Module, "module", "", None, (1, lines.count()));
        walk
    }

    pub(crate) fn module(&mut self, body: &'a [Stmt]) {
        self.tests = Tests::of(body);
        self.docstring_of(body);
        self.here().bound = Bound::of(body);
        self.note_values(body);
        self.visit_body(body);
        self.add_exports(body, self.file == FileKind::Package);
        self.facts.has_side_effects = has_effects(body);
    }

    /// With the docstrings in the order of the text.
    pub(crate) fn finish(self) -> (Facts<'a>, Vec<TextRange>) {
        (self.facts, self.docstrings)
    }

    pub(crate) fn push(
        &mut self,
        kind: AroundKind,
        scope_kind: &'static str,
        name: &'a str,
        symbol: Option<usize>,
        (line_start, line_end): (u32, u32),
    ) {
        let scope = codemap_text::count(self.facts.scopes.len());
        self.facts.scopes.push(Scope {
            kind: scope_kind,
            parent: self.around.last().map(|outer| outer.scope),
            line_start,
            line_end,
            owner: symbol.is_some().then_some(name),
        });
        self.around.push(Around {
            kind,
            name,
            scope,
            symbol,
            complexity: Complexity::default(),
            is_async: false,
            is_generator: false,
            loops: 0,
            tries: 0,
            constants: FxHashSet::default(),
            suite: None,
            bound: Bound::default(),
            bound_so_far: Vec::new(),
            inner: Vec::new(),
            receiver: None,
            typed: Vec::new(),
            parameters: Vec::new(),
            values: Vec::new(),
            checked: Vec::new(),
            given: Vec::new(),
        });
    }

    pub(crate) fn pop(&mut self) -> Around<'a> {
        self.around.pop().expect("one for each that was pushed")
    }

    pub(crate) fn here(&mut self) -> &mut Around<'a> {
        self.around.last_mut().expect("the module is always there")
    }

    pub(crate) fn innermost(&self) -> &Around<'a> {
        self.around.last().expect("the module is always there")
    }

    /// `Client.send`, or `<module>`.
    pub(crate) fn path(&self) -> String {
        let names: Vec<&str> = self.around[1..].iter().map(|around| around.name).collect();
        if names.is_empty() { "<module>".to_owned() } else { names.join(".") }
    }

    pub(crate) fn text(&self, range: TextRange) -> &'a str {
        &self.source[range]
    }

    pub(crate) fn line(&self, at: TextSize) -> u32 {
        self.lines.line(at.to_u32())
    }

    /// The end of a range is after its last character.
    pub(crate) fn last_line(&self, range: TextRange) -> u32 {
        self.lines.line(range.end().to_u32().saturating_sub(1).max(range.start().to_u32()))
    }

    pub(crate) fn columns(&self, range: TextRange) -> (Position, u32) {
        self.lines.columns(range.start().to_u32(), range.end().to_u32())
    }

    pub(crate) fn mark(&mut self, kind: &'static str, range: TextRange, detail: Option<&'a str>) {
        self.mark_with(kind, range, detail.map(Cow::Borrowed));
    }

    pub(crate) fn mark_with(
        &mut self,
        kind: &'static str,
        range: TextRange,
        detail: Option<Cow<'a, str>>,
    ) {
        let (at, end) = self.columns(range);
        let scope = self.innermost().scope;
        self.facts.runtime_markers.push(RuntimeMarker { kind, at, end, detail, scope });
    }

    /// An import that is there on purpose, whether or not the code uses its names. In
    /// `with pytest.raises(ImportError): import gone` it is what is tested,
    /// `import a as a` passes it on, an example in a docstring needs it, and
    /// `# noqa: F401` says so. In the body of a class it makes a member.
    /// <https://typing.python.org/en/latest/spec/distributing.html#import-conventions>
    fn mark_kept(&mut self, import: TextRange, names: &[Alias]) {
        let is_passed_on =
            |alias: &Alias| alias.asname.as_ref().is_some_and(|local| local.id == alias.name.id);
        let is_in_example = |alias: &Alias| {
            let local = alias.asname.as_ref().unwrap_or(&alias.name);
            self.examples.contains(local.split('.').next().unwrap_or(local))
        };
        if self.kept > 0
            || self.innermost().kind == AroundKind::Class
            || names.iter().any(|alias| is_passed_on(alias) || is_in_example(alias))
            || self.is_said_to_stay(import)
        {
            self.mark("kept-import", import, None);
        }
    }

    /// `# noqa`, `# noqa: F401`, `# ruff: ignore[unused-import]`, `# pyflakes:ignore`
    /// or `# pylint: disable=unused-import` in one of its lines.
    fn is_said_to_stay(&self, import: TextRange) -> bool {
        let after = &self.source[import.end().to_usize()..];
        let end = after.find('\n').unwrap_or(after.len());
        let text = &self.source[import.start().to_usize()..import.end().to_usize() + end];
        text.split('\n').filter_map(|line| line.split_once('#')).any(|(_, comment)| {
            let is_ignored = comment.contains("ruff: ignore[")
                && ["unused-import", "F401"].iter().any(|rule| comment.contains(rule));
            is_ignored
                || comment.split('#').map(str::trim_ascii).any(|part| {
                    is_for_imports(part, "noqa")
                        || is_off_in_pylint(part)
                        || is_off_in_pyflakes(part)
                })
        })
    }

    /// The name in `size = 3`, if the class around it has no `size` yet.
    fn first_time_in_class(&self, statement: &'a Stmt) -> Option<&'a str> {
        let Stmt::Assign(assign) = statement else { return None };
        let [Expr::Name(name)] = &*assign.targets else { return None };
        let around = self.innermost();
        let is_new =
            around.kind == AroundKind::Class && !around.constants.contains(name.id.as_str());
        is_new.then(|| self.text(name.range()))
    }

    fn waits_for_an_error(&self, item: &WithItem) -> bool {
        let Expr::Call(call) = &item.context_expr else { return false };
        let callee = self.text(call.func.range());
        matches!(
            callee.rsplit('.').next().unwrap_or(callee),
            "raises"
                | "warns"
                | "deprecated_call"
                | "assertRaises"
                | "assertRaisesRegex"
                | "assertWarns"
                | "assertWarnsRegex"
                | "catch_warnings"
        )
    }

    pub(crate) fn is_in_loop(&self) -> bool {
        self.innermost().loops > 0
    }

    pub(crate) fn is_in_try(&self) -> bool {
        self.innermost().tries > 0
    }

    pub(crate) fn docstring_of(&mut self, body: &[Stmt]) -> Option<String> {
        let text = docstring(body)?;
        self.docstrings.push(text.range());
        Some(crate::docs::clean(text.value.to_str()))
    }

    fn nested(&mut self, read: impl FnOnce(&mut Self)) {
        self.here().complexity.enter();
        read(self);
        self.here().complexity.leave();
    }

    fn in_loop(&mut self, read: impl FnOnce(&mut Self)) {
        self.here().loops += 1;
        read(self);
        self.here().loops -= 1;
    }

    fn branch(&mut self) {
        let complexity = &mut self.here().complexity;
        complexity.branches += 1;
        complexity.structure();
    }

    fn body_of_loop(&mut self, body: &'a [Stmt], otherwise: &'a [Stmt]) {
        self.in_loop(|walk| walk.nested(|walk| walk.visit_body(body)));
        if !otherwise.is_empty() {
            self.here().complexity.cognitive += 1;
            self.nested(|walk| walk.visit_body(otherwise));
        }
    }

    fn if_statement(&mut self, statement: &'a StmtIf) {
        self.branch();
        self.visit_expr(&statement.test);
        if is_main_guard(&statement.test) {
            self.mark("main", statement.test.range(), None);
        }
        let was_type_checking = self.is_type_checking;
        self.is_type_checking |= is_type_checking(&statement.test);
        self.nested(|walk| walk.visit_body(&statement.body));
        self.is_type_checking = was_type_checking;
        for clause in &statement.elif_else_clauses {
            self.elif_or_else(clause);
        }
    }

    /// It is as deep as its `if`, so it counts only once.
    fn elif_or_else(&mut self, clause: &'a ElifElseClause) {
        self.here().complexity.cognitive += 1;
        if let Some(test) = &clause.test {
            self.here().complexity.branches += 1;
            self.visit_expr(test);
        }
        self.nested(|walk| walk.visit_body(&clause.body));
    }

    fn try_statement(&mut self, statement: &'a StmtTry) {
        let handlers = statement.handlers.iter().map(|ExceptHandler::ExceptHandler(one)| one);
        let mut bodies = handlers.clone().map(|handler| &*handler.body);
        let name = handlers.clone().find_map(|handler| handler.name.as_ref());
        self.facts.tries.push(Try {
            scope: self.innermost().scope,
            line_start: self.line(statement.start()),
            line_end: self.last_line(statement.range()),
            has_except: !statement.handlers.is_empty(),
            name: name.map(|name| self.text(name.range())),
            raises_again: bodies.clone().any(raises_again),
            only_logs: bodies.clone().any(|body| self.only_logs(body)),
            is_empty: bodies.any(is_empty),
            has_finally: !statement.finalbody.is_empty(),
        });
        self.here().tries += 1;
        self.visit_body(&statement.body);
        self.here().tries -= 1;
        for handler in handlers {
            self.branch();
            if let Some(kind) = &handler.type_ {
                self.visit_expr(kind);
            }
            if let Some(name) = &handler.name {
                self.note_declared(name);
            }
            self.nested(|walk| walk.visit_body(&handler.body));
        }
        self.visit_body(&statement.orelse);
        self.visit_body(&statement.finalbody);
    }

    fn case(&mut self, case: &'a MatchCase) {
        // `case _:` is the way that is left.
        let takes_all = matches!(&case.pattern, Pattern::MatchAs(all) if all.pattern.is_none());
        self.here().complexity.branches += u32::from(!takes_all || case.guard.is_some());
        self.visit_pattern(&case.pattern);
        self.nested(|walk| {
            if let Some(guard) = &case.guard {
                walk.visit_expr(guard);
            }
            walk.visit_body(&case.body);
        });
    }

    fn ternary(&mut self, expression: &'a ExprIf) {
        self.branch();
        self.visit_expr(&expression.test);
        self.nested(|walk| {
            walk.visit_expr(&expression.body);
            walk.visit_expr(&expression.orelse);
        });
    }

    fn logic(&mut self, expression: &'a ExprBoolOp, is_inner: bool) {
        if !is_inner {
            self.here().complexity.logic(expression);
        }
        for value in &expression.values {
            match value {
                Expr::BoolOp(inner) => self.logic(inner, true),
                value => self.visit_expr(value),
            }
        }
    }

    /// `[f(x) for x in xs]` is a loop too: `f` runs once in each round.
    fn comprehension(&mut self, generators: &'a [Comprehension], each: &[&'a Expr]) {
        let bound = Bound::of_targets(generators.iter().map(|one| &one.target));
        for (at, generator) in generators.iter().enumerate() {
            self.here().complexity.branches += 1 + codemap_text::count(generator.ifs.len());
            // Only the first one is read before the names behind `for` are there.
            if at == 1 {
                self.here().inner.push(bound.clone());
            }
            self.visit_expr(&generator.iter);
        }
        if generators.len() < 2 {
            self.here().inner.push(bound);
        }
        self.in_loop(|walk| {
            generators.iter().flat_map(|one| &one.ifs).for_each(|test| walk.visit_expr(test));
            for one in each {
                walk.visit_expr(one);
            }
        });
        self.here().inner.pop();
    }

    fn lambda(&mut self, lambda: &'a ExprLambda) {
        for parameter in lambda.parameters.iter().flat_map(|all| &**all) {
            parameter.default().into_iter().for_each(|value| self.visit_expr(value));
        }
        self.here().inner.push(Bound::of_lambda(lambda.parameters.as_deref()));
        self.lambdas += 1;
        self.visit_expr(&lambda.body);
        self.lambdas -= 1;
        self.here().inner.pop();
    }

    /// What belongs to the scope around the function that was just entered.
    pub(crate) fn outside(&mut self, read: impl FnOnce(&mut Self)) {
        let before = std::mem::replace(&mut self.is_outside, true);
        read(self);
        self.is_outside = before;
    }

    fn only_logs(&self, body: &[Stmt]) -> bool {
        !body.is_empty()
            && body.iter().all(|statement| {
                let Stmt::Expr(statement) = statement else { return false };
                let Expr::Call(call) = &*statement.value else { return false };
                let callee = self.text(call.func.range());
                let object = callee.split('.').rev().nth(1).unwrap_or_default().to_lowercase();
                callee == "print" || matches!(&*object, "log" | "logger" | "logging" | "_logger")
            })
    }
}

impl<'a> Visitor<'a> for Walk<'a> {
    fn visit_stmt(&mut self, statement: &'a Stmt) {
        match statement {
            Stmt::FunctionDef(function) => self.function(function),
            Stmt::ClassDef(class) => self.class(class),
            Stmt::Import(import) => {
                self.mark_kept(import.range(), &import.names);
                self.import(import);
            }
            Stmt::ImportFrom(import) => {
                self.mark_kept(import.range(), &import.names);
                self.import_from(import);
            }
            Stmt::If(statement) => self.if_statement(statement),
            Stmt::Try(statement) => self.try_statement(statement),
            Stmt::For(statement) => {
                self.branch();
                self.visit_expr(&statement.iter);
                self.visit_expr(&statement.target);
                self.body_of_loop(&statement.body, &statement.orelse);
            }
            Stmt::While(statement) => {
                self.branch();
                self.in_loop(|walk| walk.visit_expr(&statement.test));
                self.body_of_loop(&statement.body, &statement.orelse);
            }
            Stmt::Match(statement) => {
                self.here().complexity.structure();
                self.visit_expr(&statement.subject);
                statement.cases.iter().for_each(|case| self.case(case));
            }
            Stmt::With(with) => {
                let waits = with.items.iter().any(|item| self.waits_for_an_error(item));
                self.kept += u32::from(waits);
                walk_stmt(self, statement);
                self.kept -= u32::from(waits);
            }
            Stmt::Raise(raise) => {
                self.mark_raise(raise);
                walk_stmt(self, statement);
            }
            Stmt::Assign(_) | Stmt::AnnAssign(_) | Stmt::TypeAlias(_) => {
                let new = self.first_time_in_class(statement);
                self.declare(statement);
                let before = std::mem::replace(&mut self.new_member, new);
                self.note_type_name(statement);
                walk_stmt(self, statement);
                self.new_member = before;
                if let Stmt::AnnAssign(assign) = statement
                    && let Some(value) = &assign.value
                    && self.text(assign.annotation.range()).ends_with("TypeAlias")
                {
                    self.quoted_types(value);
                }
                // `Handler = Union[str, "Handler"]`
                if let Stmt::Assign(assign) = statement
                    && let Expr::Subscript(subscript) = &*assign.value
                    && is_generic(self.text(subscript.value.range()))
                {
                    self.quoted_types(&assign.value);
                }
            }
            _ => {
                if let Some(names) = names_of_outer_scopes(statement) {
                    self.note_global(names);
                }
                walk_stmt(self, statement);
            }
        }
    }

    fn visit_pattern(&mut self, pattern: &'a Pattern) {
        self.note_pattern(pattern);
        walk_pattern(self, pattern);
    }

    fn visit_annotation(&mut self, annotation: &'a Expr) {
        let was_annotation = std::mem::replace(&mut self.is_annotation, true);
        self.visit_expr(annotation);
        self.is_annotation = was_annotation;
    }

    /// `Item` in `class Store[T: Item]`
    fn visit_type_param(&mut self, param: &'a TypeParam) {
        let was_annotation = std::mem::replace(&mut self.is_annotation, true);
        walk_type_param(self, param);
        self.is_annotation = was_annotation;
    }

    fn visit_expr(&mut self, expression: &'a Expr) {
        if matches!(expression, Expr::Call(_) | Expr::Subscript(_))
            && self.asks_for_own_name(expression)
        {
            return;
        }
        match expression {
            Expr::Call(call) => {
                self.call(call);
                self.get_fixture(call);
                let was_annotation = std::mem::replace(&mut self.is_annotation, false);
                walk_expr(self, expression);
                self.is_annotation = was_annotation;
            }
            Expr::Await(waiting) => {
                self.waits_for(waiting);
                walk_expr(self, expression);
            }
            Expr::Subscript(subscript) => {
                self.mark_environment(subscript);
                let was_annotation = self.is_annotation;
                self.visit_expr(&subscript.value);
                self.is_annotation &= !is_literal(&subscript.value);
                self.visit_expr(&subscript.slice);
                self.is_annotation = was_annotation;
            }
            Expr::Yield(_) | Expr::YieldFrom(_) => {
                self.here().is_generator = true;
                walk_expr(self, expression);
            }
            Expr::If(ternary) => self.ternary(ternary),
            Expr::BoolOp(logic) => self.logic(logic, false),
            Expr::Lambda(lambda) => self.nested(|walk| walk.lambda(lambda)),
            Expr::Name(name) => self.name(name),
            Expr::Attribute(attribute) => {
                if !self.attribute(attribute) {
                    self.visit_expr(&attribute.value);
                }
            }
            Expr::StringLiteral(text) if self.is_annotation => {
                text.value.iter().for_each(|part| self.quoted_annotation(part));
            }
            Expr::ListComp(list) => self.comprehension(&list.generators, &[&list.elt]),
            Expr::SetComp(set) => self.comprehension(&set.generators, &[&set.elt]),
            Expr::Generator(all) => self.comprehension(&all.generators, &[&all.elt]),
            Expr::DictComp(dict) => {
                let each: Vec<&Expr> =
                    dict.key.iter().map(|key| &**key).chain([&*dict.value]).collect();
                self.comprehension(&dict.generators, &each);
            }
            _ => walk_expr(self, expression),
        }
    }
}

/// `__name__ == "__main__"`: the file is a program.
pub(crate) fn is_main_guard(test: &Expr) -> bool {
    let Expr::Compare(compare) = test else { return false };
    let is_main =
        |one: &Expr| matches!(one, Expr::StringLiteral(text) if text.value.to_str() == "__main__");
    let is_name = |one: &Expr| matches!(one, Expr::Name(name) if name.id == "__name__");
    let [left, right] = &*compare.operands else { return false };
    is_main(left) && is_name(right) || is_name(left) && is_main(right)
}

/// `TYPE_CHECKING` or `typing.TYPE_CHECKING`
pub(crate) fn is_type_checking(test: &Expr) -> bool {
    match test {
        Expr::Name(name) => name.id == "TYPE_CHECKING",
        Expr::Attribute(attribute) => attribute.attr.id == "TYPE_CHECKING",
        _ => false,
    }
}

/// Only `pass` or `...`
fn is_empty(body: &[Stmt]) -> bool {
    body.iter().all(|statement| match statement {
        Stmt::Pass(_) => true,
        Stmt::Expr(statement) => statement.value.is_ellipsis_literal_expr(),
        _ => false,
    })
}

fn raises_again(body: &[Stmt]) -> bool {
    body.iter().any(|statement| match statement {
        Stmt::Raise(_) => true,
        Stmt::If(statement) => {
            raises_again(&statement.body)
                || statement.elif_else_clauses.iter().any(|clause| raises_again(&clause.body))
        }
        _ => false,
    })
}

/// `# flake8: noqa`, `# ruff: noqa: F401` or `# pylint: disable=unused-import` in a line of its own is for the whole file.
fn says_that_imports_stay(source: &str) -> bool {
    (source.contains(": noqa") || source.contains("pylint:"))
        && source.split('\n').filter_map(|line| line.trim_ascii().strip_prefix('#')).any(
            |comment| {
                let comment = comment.trim_ascii();
                is_for_imports(comment, "flake8: noqa")
                    || is_for_imports(comment, "ruff: noqa")
                    || is_off_in_pylint(comment)
            },
        )
}

/// `store` and `save` in `>>> store.save()`, in the lines with `...` below, and in
/// `# type: Store`.
fn words_in_examples(source: &str) -> FxHashSet<&str> {
    let mut words = FxHashSet::default();
    for (at, mark) in source.match_indices("# type: ") {
        let types = source[at + mark.len()..].split('\n').next().unwrap_or_default();
        if !types.starts_with("ignore") {
            words.extend(types.split(|c: char| !(c.is_alphanumeric() || c == '_')));
        }
    }
    if source.contains(">>> ") {
        let lines = source.split('\n').map(str::trim_ascii_start);
        let code = lines
            .filter_map(|line| line.strip_prefix(">>> ").or_else(|| line.strip_prefix("... ")));
        for line in code {
            words.extend(line.split(|c: char| !(c.is_alphanumeric() || c == '_')));
        }
    }
    words
}

/// `Union` and `typing.Union`, in whose brackets a text is a type.
fn is_generic(name: &str) -> bool {
    matches!(
        name.rsplit('.').next().unwrap_or(name),
        "Annotated"
            | "Awaitable"
            | "Callable"
            | "Coroutine"
            | "Dict"
            | "Iterable"
            | "Iterator"
            | "List"
            | "Mapping"
            | "Optional"
            | "Sequence"
            | "Set"
            | "Tuple"
            | "Type"
            | "Union"
            | "dict"
            | "list"
            | "set"
            | "tuple"
            | "type"
    )
}

/// `pyflakes:ignore`
fn is_off_in_pyflakes(comment: &str) -> bool {
    comment
        .strip_prefix("pyflakes:")
        .is_some_and(|rest| rest.trim_ascii_start().starts_with("ignore"))
}

/// `pylint: disable=cyclic-import, unused-import`
fn is_off_in_pylint(comment: &str) -> bool {
    let Some(rules) = comment.strip_prefix("pylint:") else { return false };
    let rules = rules.trim_ascii_start();
    rules.starts_with("disable=") && (rules.contains("unused-import") || rules.contains("W0611"))
}

/// Whether a comment is this mark, for all rules or for the one about imports.
fn is_for_imports(comment: &str, mark: &str) -> bool {
    // `# NOQA` too
    let start = comment.get(..mark.len()).filter(|start| start.eq_ignore_ascii_case(mark));
    let Some(rules) = start.map(|start| &comment[start.len()..]) else { return false };
    match rules.trim_ascii_start().strip_prefix(':') {
        Some(rules) => {
            let rules = rules.trim_ascii_start().to_ascii_uppercase();
            let letters = rules.bytes().take_while(u8::is_ascii_alphabetic).count();
            // `# noqa: the tests need it` names no rule, so it is for all of them.
            let has_rule =
                letters > 0 && rules.as_bytes().get(letters).is_some_and(u8::is_ascii_digit);
            !has_rule || rules.contains("F401")
        }
        None => !rules.starts_with(|c: char| c.is_alphanumeric()),
    }
}
