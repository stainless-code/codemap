//! What a module offers under each name, once it is loaded.

use std::ops::Range;

use indexmap::IndexMap;
use ruff_python_ast::visitor::Visitor;
use ruff_python_ast::{Expr, ExprList, ExprTuple, Stmt, StringLiteral};
use ruff_text_size::{Ranged, TextSize};
use rustc_hash::{FxBuildHasher, FxHashMap};

/// A name that the module binds, with the places that can have done it.
#[derive(Debug)]
pub(crate) struct Offer<'a> {
    pub(crate) name: &'a str,
    /// Where the name stands in an import.
    pub(crate) imports: Vec<TextSize>,
    /// Where the module declares it.
    pub(crate) own: Option<TextSize>,
}

struct Binding<'a> {
    name: &'a str,
    at: TextSize,
    what: What,
    /// The `if`, `try` and `match` around it, each with the arm.
    arms: Vec<(TextSize, usize)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum What {
    Import,
    Own,
    /// `name = None`, which often stands in for an import that failed.
    Nothing,
}

/// In the order in which the names come first. `import a.b` binds `a`.
///
/// A binding is gone if a later one runs whenever it ran. Of those that are left,
/// an import goes before a declaration: a module that has both declares the name
/// in case the import fails.
pub(crate) fn offers_of(body: &[Stmt]) -> Vec<Offer<'_>> {
    let mut bindings = Vec::new();
    collect(body, &mut Vec::new(), &mut bindings);
    let mut by_name: IndexMap<&str, Vec<&Binding>, FxBuildHasher> = IndexMap::default();
    for binding in &bindings {
        let known = by_name.entry(binding.name).or_default();
        // `from a import *` leaves the names of `from b import *` as they are.
        known.retain(|one| binding.name == "*" || !one.arms.starts_with(&binding.arms));
        known.push(binding);
    }
    by_name.into_iter().map(|(name, left)| choose(name, &left)).collect()
}

fn choose<'a>(name: &'a str, left: &[&Binding<'a>]) -> Offer<'a> {
    let last = |what| left.iter().rev().find(|one| one.what == what).map(|one| one.at);
    let imports: Vec<TextSize> =
        left.iter().filter(|one| one.what == What::Import).map(|one| one.at).collect();
    let nothing = if imports.is_empty() { last(What::Nothing) } else { None };
    Offer { name, imports, own: last(What::Own).or(nothing) }
}

fn collect<'a>(
    body: &'a [Stmt],
    arms: &mut Vec<(TextSize, usize)>,
    bindings: &mut Vec<Binding<'a>>,
) {
    for statement in body {
        let mut bind = |name: &'a str, at: TextSize, what: What| {
            bindings.push(Binding { name, at, what, arms: arms.clone() });
        };
        match statement {
            Stmt::FunctionDef(function) => {
                bind(&function.name.id, function.name.start(), What::Own);
            }
            Stmt::ClassDef(class) => bind(&class.name.id, class.name.start(), What::Own),
            Stmt::Assign(assign) => {
                let what =
                    if assign.value.is_none_literal_expr() { What::Nothing } else { What::Own };
                assign.targets.iter().for_each(|target| bind_target(target, what, &mut bind));
            }
            Stmt::AnnAssign(assign) => {
                let is_nothing =
                    assign.value.as_ref().is_none_or(|value| value.is_none_literal_expr());
                let what = if is_nothing { What::Nothing } else { What::Own };
                bind_target(&assign.target, what, &mut bind);
            }
            Stmt::TypeAlias(alias) => bind_target(&alias.name, What::Own, &mut bind),
            Stmt::Import(import) => {
                for alias in &import.names {
                    let local = alias.asname.as_ref().unwrap_or(&alias.name);
                    let first = local.id.split('.').next().unwrap_or(&local.id);
                    bind(first, local.start(), What::Import);
                }
            }
            Stmt::ImportFrom(import) => {
                for alias in &import.names {
                    let local = alias.asname.as_ref().unwrap_or(&alias.name);
                    bind(&local.id, local.start(), What::Import);
                }
            }
            _ => {
                for (arm, body) in arms_of(statement).into_iter().enumerate() {
                    // A loop or a `with` has only one way through it.
                    let is_choice =
                        matches!(statement, Stmt::If(_) | Stmt::Try(_) | Stmt::Match(_));
                    if is_choice {
                        arms.push((statement.start(), arm));
                    }
                    collect(body, arms, bindings);
                    if is_choice {
                        arms.pop();
                    }
                }
            }
        }
    }
}

fn bind_target<'a>(target: &'a Expr, what: What, bind: &mut impl FnMut(&'a str, TextSize, What)) {
    match target {
        Expr::Name(name) => bind(&name.id, name.start(), what),
        Expr::Tuple(tuple) => tuple.elts.iter().for_each(|one| bind_target(one, what, bind)),
        Expr::List(list) => list.elts.iter().for_each(|one| bind_target(one, what, bind)),
        Expr::Starred(starred) => bind_target(&starred.value, what, bind),
        _ => {}
    }
}

/// The blocks of a statement that belong to the scope around it.
fn arms_of(statement: &Stmt) -> Vec<&[Stmt]> {
    match statement {
        Stmt::If(choice) => std::iter::once(&*choice.body)
            .chain(choice.elif_else_clauses.iter().map(|clause| &*clause.body))
            .collect(),
        // The body and what follows it are one way, each handler is another.
        Stmt::Try(block) => std::iter::once(&*block.body)
            .chain(
                block
                    .handlers
                    .iter()
                    .filter_map(|handler| Some(&*handler.as_except_handler()?.body)),
            )
            .chain([&*block.orelse, &*block.finalbody])
            .collect(),
        Stmt::Match(choice) => choice.cases.iter().map(|case| &*case.body).collect(),
        Stmt::For(block) => vec![&block.body, &block.orelse],
        Stmt::While(block) => vec![&block.body, &block.orelse],
        Stmt::With(block) => vec![&block.body],
        _ => Vec::new(),
    }
}

/// What `__all__` names.
#[derive(Debug)]
pub(crate) struct Listed<'a> {
    pub(crate) names: Vec<&'a str>,
    /// Whether these are all, and not a part such as `*other.__all__`.
    pub(crate) is_complete: bool,
}

/// The texts in `__all__ = [...]`, also those that come later. Nothing if the
/// module has no such list.
pub(crate) fn listed_names(body: &[Stmt]) -> Option<Listed<'_>> {
    let mut listed: Option<Listed> = None;
    add_listed(body, &mut listed);
    listed
}

fn add_listed<'a>(body: &'a [Stmt], listed: &mut Option<Listed<'a>>) {
    for statement in body {
        let values = match statement {
            Stmt::Assign(assign) if assign.targets.iter().any(is_all) => {
                std::slice::from_ref(&*assign.value)
            }
            Stmt::AnnAssign(assign) if is_all(&assign.target) => match &assign.value {
                Some(value) => std::slice::from_ref(&**value),
                None => continue,
            },
            Stmt::AugAssign(assign) if is_all(&assign.target) => {
                std::slice::from_ref(&*assign.value)
            }
            // `__all__.extend([...])`
            Stmt::Expr(line) => match &*line.value {
                Expr::Call(call)
                    if call.func.as_attribute_expr().is_some_and(|it| is_all(&it.value)) =>
                {
                    &*call.arguments.args
                }
                _ => continue,
            },
            // `if HAS_AUDIO: __all__ += ["play"]`
            Stmt::If(one) => {
                add_listed(&one.body, listed);
                one.elif_else_clauses.iter().for_each(|other| add_listed(&other.body, listed));
                continue;
            }
            Stmt::Try(one) => {
                add_listed(&one.body, listed);
                add_listed(&one.orelse, listed);
                continue;
            }
            _ => continue,
        };
        let listed = listed.get_or_insert_with(|| Listed { names: Vec::new(), is_complete: true });
        for value in values {
            listed.is_complete &= add_texts(value, &mut listed.names);
        }
    }
}

/// Where these texts stand, without their quotes.
pub(crate) fn listed_places(body: &[Stmt]) -> Option<Vec<Range<usize>>> {
    struct Texts(Vec<Range<usize>>);
    impl<'a> Visitor<'a> for Texts {
        fn visit_string_literal(&mut self, text: &'a StringLiteral) {
            self.0.push(crate::uses::range(text.content_range()));
        }
    }
    let mut texts = Texts(Vec::new());
    let mut has_list = false;
    for statement in body {
        let is_list = match statement {
            Stmt::Assign(assign) => assign.targets.iter().any(is_all),
            Stmt::AnnAssign(assign) => is_all(&assign.target),
            Stmt::AugAssign(assign) => is_all(&assign.target),
            Stmt::Expr(line) => line.value.as_call_expr().is_some_and(|call| {
                call.func.as_attribute_expr().is_some_and(|it| is_all(&it.value))
            }),
            _ => false,
        };
        if is_list {
            has_list = true;
            texts.visit_stmt(statement);
        }
    }
    has_list.then_some(texts.0)
}

fn is_all(target: &Expr) -> bool {
    target.as_name_expr().is_some_and(|name| name.id == "__all__")
}

/// Whether everything in `value` is a text.
fn add_texts<'a>(value: &'a Expr, texts: &mut Vec<&'a str>) -> bool {
    match value {
        Expr::List(ExprList { elts, .. }) | Expr::Tuple(ExprTuple { elts, .. }) => {
            let mut are_all_texts = true;
            for one in elts {
                are_all_texts &= add_texts(one, texts);
            }
            are_all_texts
        }
        Expr::BinOp(sum) => {
            let left = add_texts(&sum.left, texts);
            add_texts(&sum.right, texts) && left
        }
        Expr::StringLiteral(text) => {
            texts.push(text.value.to_str());
            true
        }
        _ => false,
    }
}

/// Which names a module binds, each with the source of its import, if it is one.
pub fn names_of_module(source: &str) -> Vec<(String, Option<String>)> {
    crate::depth::with_stack(source, || {
        let options = ruff_python_ast::PySourceType::Python;
        let parsed = ruff_python_parser::parse_unchecked_source(source, options);
        let mut names = Vec::new();
        add_names(parsed.suite(), &mut names);
        names
    })
    .unwrap_or_default()
}

fn add_names(body: &[Stmt], names: &mut Vec<(String, Option<String>)>) {
    let mut bindings = Vec::new();
    collect(body, &mut Vec::new(), &mut bindings);
    let mut sources: FxHashMap<TextSize, String> = FxHashMap::default();
    add_sources(body, &mut sources);
    for Binding { name, at, .. } in bindings {
        names.push((name.to_owned(), sources.get(&at).cloned()));
    }
}

fn add_sources(body: &[Stmt], sources: &mut FxHashMap<TextSize, String>) {
    for statement in body {
        if let Stmt::ImportFrom(import) = statement {
            let module = import.module.as_ref().map_or("", |module| &module.id);
            let source = format!("{}{module}", ".".repeat(import.level as usize));
            for alias in &import.names {
                let local = alias.asname.as_ref().unwrap_or(&alias.name);
                sources.insert(local.start(), source.clone());
            }
        }
        for body in arms_of(statement) {
            add_sources(body, sources);
        }
    }
}
