//! The statements of a module one after the other, for whoever moves one of them to
//! another file.

use std::ops::Range;

use ruff_python_ast::token::TokenKind;
use ruff_python_ast::visitor::Visitor;
use ruff_python_ast::{Expr, PySourceType, Stmt};
use ruff_text_size::Ranged;

use crate::statements::{ImportStatement, all_imports};
use crate::uses::range;
use crate::{depth, effects, walk};

/// All places are in bytes.
#[derive(Debug, Default)]
pub struct Layout {
    pub statements: Vec<Statement>,
    pub comments: Vec<Range<usize>>,
    /// All imports of the file, also those in functions.
    pub imports: Vec<ImportStatement>,
    /// A parameter, a result or a variable has its type.
    pub has_annotations: bool,
}

struct Annotations(bool);

impl<'a> Visitor<'a> for Annotations {
    fn visit_annotation(&mut self, _: &'a Expr) {
        self.0 = true;
    }
}

#[derive(Clone, Debug)]
pub struct Statement {
    /// From the first decorator on.
    pub place: Range<usize>,
    pub kind: StatementKind,
    /// The names that it gives a value itself, not in a block in it.
    pub names: Vec<Range<usize>>,
    /// `save` in `save.retries = 3`, if it does nothing else.
    pub adds_to: Option<Range<usize>>,
    /// It does something when the file loads, such as a call or a decorator that keeps
    /// the function.
    pub has_effects: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StatementKind {
    Docstring,
    /// `from __future__ import annotations`
    Future,
    Import,
    /// `if TYPE_CHECKING:` with nothing but imports in it, and no `else`.
    TypeImports,
    /// `if __name__ == "__main__":`
    Main,
    /// `def` and `class`
    Definition,
    /// `a = 1`, `a: int` and `type A = int`
    Assignment,
    Other,
}

/// Nothing for a file with a syntax error.
pub fn layout(source: &str) -> Option<Layout> {
    depth::with_stack(source, || read(source)).flatten()
}

fn read(source: &str) -> Option<Layout> {
    let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
    if !parsed.errors().is_empty() {
        return None;
    }
    let body = parsed.suite();
    let comments = parsed.tokens().iter().filter(|token| token.kind() == TokenKind::Comment);
    let mut annotations = Annotations(false);
    annotations.visit_body(body);
    Some(Layout {
        has_annotations: annotations.0,
        statements: body.iter().enumerate().map(|(at, one)| to_statement(one, at == 0)).collect(),
        comments: comments.map(|token| range(token.range())).collect(),
        imports: all_imports(source, body),
    })
}

fn to_statement(statement: &Stmt, is_first: bool) -> Statement {
    let mut place = range(statement.range());
    let decorators = match statement {
        Stmt::FunctionDef(function) => &*function.decorator_list,
        Stmt::ClassDef(class) => &*class.decorator_list,
        _ => &[],
    };
    if let Some(first) = decorators.first() {
        place.start = place.start.min(range(first.range()).start);
    }
    let mut names = Vec::new();
    let mut adds_to = None;
    let kind = match statement {
        Stmt::FunctionDef(function) => {
            names.push(range(function.name.range()));
            StatementKind::Definition
        }
        Stmt::ClassDef(class) => {
            names.push(range(class.name.range()));
            StatementKind::Definition
        }
        Stmt::Assign(assign) => {
            assign.targets.iter().for_each(|target| add_names(target, &mut names));
            if let [target] = &*assign.targets {
                adds_to = root_of(target);
            }
            StatementKind::Assignment
        }
        Stmt::AnnAssign(assign) => {
            add_names(&assign.target, &mut names);
            StatementKind::Assignment
        }
        Stmt::AugAssign(assign) => {
            add_names(&assign.target, &mut names);
            StatementKind::Assignment
        }
        Stmt::TypeAlias(alias) => {
            add_names(&alias.name, &mut names);
            StatementKind::Assignment
        }
        Stmt::Import(_) => StatementKind::Import,
        Stmt::ImportFrom(import) => {
            let is_future = import.module.as_ref().is_some_and(|module| module.id == "__future__");
            if is_future { StatementKind::Future } else { StatementKind::Import }
        }
        Stmt::If(one) if walk::is_main_guard(&one.test) => StatementKind::Main,
        Stmt::If(one)
            if walk::is_type_checking(&one.test)
                && one.elif_else_clauses.is_empty()
                && one
                    .body
                    .iter()
                    .all(|it| matches!(it, Stmt::Import(_) | Stmt::ImportFrom(_))) =>
        {
            StatementKind::TypeImports
        }
        Stmt::Expr(line) if is_first && line.value.is_string_literal_expr() => {
            StatementKind::Docstring
        }
        _ => StatementKind::Other,
    };
    let has_effects = effects::has_effects(std::slice::from_ref(statement));
    Statement { place, kind, names, adds_to, has_effects }
}

fn add_names(target: &Expr, names: &mut Vec<Range<usize>>) {
    match target {
        Expr::Name(name) => names.push(range(name.range())),
        Expr::Tuple(tuple) => tuple.elts.iter().for_each(|one| add_names(one, names)),
        Expr::List(list) => list.elts.iter().for_each(|one| add_names(one, names)),
        Expr::Starred(starred) => add_names(&starred.value, names),
        _ => {}
    }
}

/// `a` in `a.b.c`
fn root_of(target: &Expr) -> Option<Range<usize>> {
    let mut object = &target.as_attribute_expr()?.value;
    while let Expr::Attribute(inner) = &**object {
        object = &inner.value;
    }
    object.as_name_expr().map(|name| range(name.range()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use StatementKind::{
        Assignment, Definition, Docstring, Future, Import, Main, Other, TypeImports,
    };

    #[test]
    fn each_statement_has_its_kind_and_its_names() {
        for (source, kind, names, has_effects) in [
            ("'Text'", Docstring, "", false),
            ("from __future__ import annotations", Future, "", false),
            ("import a, b", Import, "", false),
            ("if TYPE_CHECKING:\n  import a\n  from b import c", TypeImports, "", false),
            ("if TYPE_CHECKING:\n  import a\nelse:\n  a = 1", Other, "", false),
            ("if __name__ == '__main__':\n  go()", Main, "", false),
            ("@app.get\ndef f(): g()", Definition, "f", true),
            ("@cache\nasync def f(): g()", Definition, "f", false),
            ("class A(B): x = 1", Definition, "A", false),
            ("a = b = 1", Assignment, "a b", false),
            ("a, (b, *c) = d()", Assignment, "a b c", false),
            ("a: int", Assignment, "a", false),
            ("type A[T] = list[T]", Assignment, "A", false),
            ("a += 1", Assignment, "a", false),
            ("a.b.c = 1", Assignment, "", true),
            ("a[0] = 1", Assignment, "", true),
            ("try:\n  a = 1\nexcept E: a = 2", Other, "", false),
            ("a.go()", Other, "", true),
        ] {
            let source = format!("{source}\n");
            let found = layout(&source).unwrap();
            let [statement] = &*found.statements else { panic!("{source}") };
            let text = |place: &Range<usize>| source[place.clone()].to_owned();
            let own: Vec<String> = statement.names.iter().map(text).collect();
            assert_eq!((statement.kind, &*own.join(" ")), (kind, names), "{source}");
            assert_eq!(statement.has_effects, has_effects, "{source}");
            assert_eq!(text(&statement.place), source.trim_ascii_end(), "{source}");
            let added_to = statement.adds_to.as_ref().map(text);
            assert_eq!(added_to, source.starts_with("a.b").then(|| "a".to_owned()), "{source}");
        }
        assert!(layout("def f(:\n").is_none());
        for (source, expected) in [
            ("def f(a, b=int): return a\n", false),
            ("class A:\n  def f(self, a: int): pass\n", true),
            ("def f() -> int: pass\n", true),
            ("def f():\n  a: int = 1\n", true),
        ] {
            assert_eq!(layout(source).unwrap().has_annotations, expected, "{source}");
        }
    }
}
