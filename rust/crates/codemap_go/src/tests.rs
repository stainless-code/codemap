//! What `go test` runs: functions with certain names, and the parts that they
//! start with `t.Run`.

use codemap_facts::Suite;
use gosyn::ast::{self, Expression, FuncDecl, FuncType, Statement};

use crate::walk::Walk;

const FRAMEWORK: &str = "go-test";

#[derive(Clone, Copy, Default)]
struct Skipped {
    always: bool,
    sometimes: bool,
}

impl<'a> Walk<'a> {
    /// The function was just entered.
    pub(crate) fn test(&mut self, function: &FuncDecl, name: &'a str, lines: (u32, u32)) {
        let takes = &function.typ.params.list;
        let takes_one = |kind: &str| matches!(&**takes, [one] if one.name.len() < 2 && type_name(&one.typ) == Some(kind));
        let is_test = self.is_test_file
            && function.recv.is_none()
            && (is_named(name, "Test") && takes_one("T")
                || is_named(name, "Fuzz") && takes_one("F")
                || is_named(name, "Example") && takes.is_empty());
        if is_test {
            let body = function.body.as_ref().map_or(&[][..], |body| &body.list);
            let skipped = skipped(&function.typ, body);
            let suite = self.add_suite(name, lines, skipped);
            self.here().suites.push(suite);
        }
    }

    /// `t.Run("empty", func(t *testing.T) { … })` in a test. Whether it is one.
    pub(crate) fn open_subtest(&mut self, call: &ast::Call) -> bool {
        if self.innermost().suites.is_empty() {
            return false;
        }
        let Expression::Selector(selector) = &*call.func else { return false };
        let [name, Expression::FuncLit(body)] = &*call.args else { return false };
        let Some(name) = self.quoted(Some(name)).filter(|_| selector.sel.name == "Run") else {
            return false;
        };
        let lines = (self.line(call.func.pos()), self.line(call.pos.1));
        let skipped = skipped(&body.typ, &body.body.list);
        let suite = self.add_suite(name, lines, skipped);
        self.here().suites.push(suite);
        true
    }

    fn add_suite(&mut self, name: &'a str, lines: (u32, u32), skipped: Skipped) -> usize {
        self.facts.suites.push(Suite {
            name,
            line_start: lines.0,
            line_end: lines.1,
            parent: self.innermost().suites.last().copied(),
            is_class: false,
            is_skipped: skipped.always,
            is_conditional: skipped.sometimes,
            framework: FRAMEWORK,
        });
        self.facts.suites.len() - 1
    }
}

/// `t.Skip("slow")` as the first thing, or below an `if`.
fn skipped(function: &FuncType, body: &[Statement]) -> Skipped {
    let Some(test) = function.params.list.first().and_then(|one| one.name.first()) else {
        return Skipped::default();
    };
    let skips = |statement: &Statement| {
        let Statement::Expr(statement) = statement else { return false };
        let Expression::Call(call) = &statement.expr else { return false };
        let Expression::Selector(called) = &*call.func else { return false };
        matches!(&*called.x, Expression::Ident(object) if object.name == test.name)
            && matches!(&*called.sel.name, "Skip" | "Skipf" | "SkipNow")
    };
    let below_if = |statement: &Statement| matches!(statement, Statement::If(one) if one.body.list.iter().any(skips));
    Skipped { always: body.first().is_some_and(skips), sometimes: body.iter().any(below_if) }
}

/// `TestAdd`, `Test_add` and `Test`, but not `Testify`.
fn is_named(name: &str, start: &str) -> bool {
    let after = name.strip_prefix(start).map(|rest| rest.chars().next());
    after.is_some_and(|next| !next.is_some_and(char::is_lowercase))
}

/// `T` of `*testing.T`
fn type_name(typ: &Expression) -> Option<&str> {
    let Expression::TypePointer(pointer) = typ else { return None };
    match &*pointer.typ {
        Expression::Selector(selector) => Some(&selector.sel.name),
        // After `import . "testing"`.
        Expression::Ident(name) => Some(&name.name),
        _ => None,
    }
}
