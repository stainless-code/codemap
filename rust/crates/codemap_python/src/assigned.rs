//! What a function, a class or a module gives to its names: `store = Store()`, and
//! `self.store = store` in the methods of a class. A name counts if every value that
//! the code gives it is of one type. `None` may stand beside it.

use ruff_python_ast::visitor::{Visitor, walk_expr, walk_stmt};
use ruff_python_ast::{Expr, ExprContext, Stmt, StmtFunctionDef};

/// Where a name gets its type from.
#[derive(Clone, Copy)]
pub(crate) enum Source<'a> {
    /// `store: Store`, which holds for each value.
    Written(&'a Expr),
    Value(&'a Expr),
    /// A loop, `with`, `except`, `del`, or a part of another value.
    Unknown,
}

/// In the order of the code. A function in the code has its own names.
pub(crate) struct Assigned<'a> {
    /// Nothing for names, or the parameter that holds the own object.
    receiver: Option<&'a str>,
    found: Vec<(&'a str, Source<'a>)>,
}

impl<'a> Assigned<'a> {
    pub(crate) fn names(body: &'a [Stmt]) -> Vec<(&'a str, Source<'a>)> {
        let mut assigned = Self { receiver: None, found: Vec::new() };
        assigned.visit_body(body);
        assigned.found
    }

    /// The attributes of `self`.
    pub(crate) fn members(method: &'a StmtFunctionDef) -> Vec<(&'a str, Source<'a>)> {
        let Some(first) = method.parameters.iter().next() else { return Vec::new() };
        let mut assigned = Self { receiver: Some(&first.name().id), found: Vec::new() };
        assigned.visit_body(&method.body);
        assigned.found
    }

    fn name_of(&self, target: &'a Expr) -> Option<&'a str> {
        match (self.receiver, target) {
            (None, Expr::Name(name)) => Some(&name.id),
            (Some(receiver), Expr::Attribute(attribute)) => {
                let object = attribute.value.as_name_expr()?;
                (object.id == receiver).then_some(&*attribute.attr.id)
            }
            _ => None,
        }
    }

    /// Gives back whether the target is a name that this is about.
    fn add(&mut self, target: &'a Expr, source: Source<'a>) -> bool {
        let name = self.name_of(target);
        let is_none = matches!(source, Source::Value(Expr::NoneLiteral(_)));
        if let Some(name) = name.filter(|_| !is_none) {
            self.found.push((name, source));
        }
        name.is_some()
    }
}

impl<'a> Visitor<'a> for Assigned<'a> {
    fn visit_stmt(&mut self, statement: &'a Stmt) {
        match statement {
            // A class and a function have their own names, but may share the object.
            Stmt::FunctionDef(_) | Stmt::ClassDef(_) if self.receiver.is_none() => {
                let global = statement.as_function_def_stmt().map_or(&[][..], |one| &one.body);
                self.found.extend(names_of_others(global).map(|name| (name, Source::Unknown)));
            }
            Stmt::Assign(assign) => {
                self.visit_expr(&assign.value);
                for target in &assign.targets {
                    if !self.add(target, Source::Value(&assign.value)) {
                        self.visit_expr(target);
                    }
                }
            }
            Stmt::AnnAssign(assign) => {
                assign.value.iter().for_each(|value| self.visit_expr(value));
                if !self.add(&assign.target, Source::Written(&assign.annotation)) {
                    self.visit_expr(&assign.target);
                }
            }
            _ => walk_stmt(self, statement),
        }
    }

    fn visit_expr(&mut self, expression: &'a Expr) {
        let is_bound = match expression {
            Expr::Name(name) => name.ctx != ExprContext::Load,
            Expr::Attribute(attribute) => attribute.ctx != ExprContext::Load,
            _ => false,
        };
        if is_bound {
            self.add(expression, Source::Unknown);
        }
        walk_expr(self, expression);
    }
}

/// `global store` in a function gives the name of the module another value.
fn names_of_others(body: &[Stmt]) -> impl Iterator<Item = &str> {
    #[derive(Default)]
    struct Others<'a>(Vec<&'a str>);
    impl<'a> Visitor<'a> for Others<'a> {
        fn visit_stmt(&mut self, statement: &'a Stmt) {
            let names = match statement {
                Stmt::Global(global) => &global.names[..],
                Stmt::Nonlocal(nonlocal) => &nonlocal.names[..],
                _ => return walk_stmt(self, statement),
            };
            self.0.extend(names.iter().map(|name| &*name.id));
        }
    }
    let mut others = Others::default();
    others.visit_body(body);
    others.0.into_iter()
}
