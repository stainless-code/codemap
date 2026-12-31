//! Which names a scope binds, by the rules of the language: a name that is bound
//! anywhere in a function belongs to it, from its first line on.

use std::collections::hash_map::Entry;

use ruff_python_ast::visitor::{Visitor, walk_expr, walk_pattern, walk_stmt};
use ruff_python_ast::{
    Alias, Expr, ExprContext, Parameters, Pattern, Stmt, StmtImport, TypeParam, TypeParams,
};
use rustc_hash::FxHashMap;

/// How a scope comes to a name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum How {
    /// By `def` or `class`, so it has a symbol.
    Declared,
    Imported,
    /// A parameter, or anything else that gets a value.
    Variable,
    /// `global` or `nonlocal`: another scope has it.
    Elsewhere,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Bound<'a> {
    names: FxHashMap<&'a str, How>,
    /// `import a.b` makes `a` known, with `a.b` in it.
    modules: FxHashMap<&'a str, Vec<&'a str>>,
}

impl<'a> Bound<'a> {
    pub(crate) fn of(body: &'a [Stmt]) -> Self {
        let mut bound = Self::default();
        bound.visit_body(body);
        bound
    }

    pub(crate) fn of_function(
        parameters: &'a Parameters,
        type_params: Option<&'a TypeParams>,
        body: &'a [Stmt],
    ) -> Self {
        let mut bound = Self::of(body);
        bound.take_parameters(parameters);
        if let Some(params) = type_params {
            bound.take_type_params(params);
        }
        bound
    }

    pub(crate) fn of_lambda(parameters: Option<&'a Parameters>) -> Self {
        let mut bound = Self::default();
        if let Some(parameters) = parameters {
            bound.take_parameters(parameters);
        }
        bound
    }

    /// The names that `for` gives a value in a comprehension.
    pub(crate) fn of_targets(targets: impl Iterator<Item = &'a Expr>) -> Self {
        let mut bound = Self::default();
        targets.for_each(|target| bound.visit_expr(target));
        bound
    }

    pub(crate) fn take_type_params(&mut self, params: &'a TypeParams) {
        for param in &params.type_params {
            let name = match param {
                TypeParam::TypeVar(one) => &one.name,
                TypeParam::TypeVarTuple(one) => &one.name,
                TypeParam::ParamSpec(one) => &one.name,
            };
            self.bind(&name.id, How::Variable);
        }
    }

    pub(crate) fn how(&self, name: &str) -> Option<How> {
        self.names.get(name).copied()
    }

    /// Of `import a.b` and `import a.c`: `a.b` and `a.c` for `a`.
    pub(crate) fn modules_of(&self, name: &str) -> &[&'a str] {
        self.modules.get(name).map_or(&[], Vec::as_slice)
    }

    fn take_parameters(&mut self, parameters: &'a Parameters) {
        for parameter in parameters {
            self.bind(&parameter.name().id, How::Variable);
        }
    }

    fn bind(&mut self, name: &'a str, how: How) {
        match self.names.entry(name) {
            Entry::Vacant(free) => {
                free.insert(how);
            }
            Entry::Occupied(mut known) => {
                // What can be looked up says more than a value.
                let is_better = match how {
                    How::Elsewhere => true,
                    How::Declared => *known.get() != How::Elsewhere,
                    How::Imported => *known.get() == How::Variable,
                    How::Variable => false,
                };
                if is_better {
                    known.insert(how);
                }
            }
        }
    }

    fn import(&mut self, import: &'a StmtImport) {
        for Alias { name, asname, .. } in &import.names {
            if let Some(local) = asname {
                self.bind(&local.id, How::Imported);
                continue;
            }
            let first = name.id.split('.').next().unwrap_or(&name.id);
            self.bind(first, How::Imported);
            self.modules.entry(first).or_default().push(&name.id);
        }
    }
}

impl<'a> Visitor<'a> for Bound<'a> {
    fn visit_stmt(&mut self, statement: &'a Stmt) {
        match statement {
            Stmt::FunctionDef(function) => {
                self.bind(&function.name.id, How::Declared);
                // What it uses while it is made can bind a name with `:=`.
                function.decorator_list.iter().for_each(|one| self.visit_decorator(one));
                for parameter in &*function.parameters {
                    parameter.default().into_iter().for_each(|value| self.visit_expr(value));
                }
            }
            Stmt::ClassDef(class) => {
                self.bind(&class.name.id, How::Declared);
                class.decorator_list.iter().for_each(|one| self.visit_decorator(one));
                class.arguments.iter().for_each(|arguments| self.visit_arguments(arguments));
            }
            Stmt::Import(import) => self.import(import),
            Stmt::ImportFrom(import) => {
                for Alias { name, asname, .. } in &import.names {
                    self.bind(&asname.as_ref().unwrap_or(name).id, How::Imported);
                }
            }
            Stmt::Global(global) => {
                global.names.iter().for_each(|name| self.bind(&name.id, How::Elsewhere));
            }
            Stmt::Nonlocal(nonlocal) => {
                nonlocal.names.iter().for_each(|name| self.bind(&name.id, How::Elsewhere));
            }
            Stmt::Try(block) => {
                for handler in &block.handlers {
                    let handler = handler.as_except_handler();
                    if let Some(name) = handler.and_then(|handler| handler.name.as_ref()) {
                        self.bind(&name.id, How::Variable);
                    }
                }
                walk_stmt(self, statement);
            }
            _ => walk_stmt(self, statement),
        }
    }

    fn visit_expr(&mut self, expression: &'a Expr) {
        match expression {
            Expr::Name(name) if name.ctx != ExprContext::Load => {
                self.bind(&name.id, How::Variable);
            }
            // Its parameters are its own, and it can't bind anything else.
            Expr::Lambda(_) => {}
            // The names behind `for` are its own. `:=` binds one around it.
            Expr::ListComp(all) => self.visit_each(&[&all.elt], &all.generators),
            Expr::SetComp(all) => self.visit_each(&[&all.elt], &all.generators),
            Expr::Generator(all) => self.visit_each(&[&all.elt], &all.generators),
            Expr::DictComp(all) => {
                let each: Vec<&Expr> =
                    all.key.iter().map(|key| &**key).chain([&*all.value]).collect();
                self.visit_each(&each, &all.generators);
            }
            _ => walk_expr(self, expression),
        }
    }

    fn visit_pattern(&mut self, pattern: &'a Pattern) {
        let name = match pattern {
            Pattern::MatchAs(one) => one.name.as_ref(),
            Pattern::MatchStar(one) => one.name.as_ref(),
            Pattern::MatchMapping(one) => one.rest(),
            _ => None,
        };
        if let Some(name) = name {
            self.bind(&name.id, How::Variable);
        }
        walk_pattern(self, pattern);
    }
}

impl<'a> Bound<'a> {
    fn visit_each(&mut self, each: &[&'a Expr], generators: &'a [ruff_python_ast::Comprehension]) {
        for one in each {
            self.visit_expr(one);
        }
        for generator in generators {
            self.visit_expr(&generator.iter);
            generator.ifs.iter().for_each(|test| self.visit_expr(test));
        }
    }
}
