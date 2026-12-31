//! Whether importing a file does something by itself: a call at its top level, or a
//! changed value of something else.

use codemap_text::PLAIN_DECORATORS;
use ruff_python_ast::{Decorator, Expr, Stmt};

pub(crate) fn has_effects(body: &[Stmt]) -> bool {
    body.iter().any(|statement| match statement {
        // `logger = get_logger()` is only a value.
        Stmt::Expr(statement) => matches!(&*statement.value, Expr::Call(_) | Expr::Await(_)),
        Stmt::Assign(assign) => assign.targets.iter().any(is_of_another),
        Stmt::AugAssign(assign) => is_of_another(&assign.target),
        Stmt::AnnAssign(assign) => assign.value.is_some() && is_of_another(&assign.target),
        Stmt::Delete(delete) => delete.targets.iter().any(is_of_another),
        Stmt::FunctionDef(function) => function.decorator_list.iter().any(keeps),
        Stmt::ClassDef(class) => class.decorator_list.iter().any(keeps) || has_effects(&class.body),
        Stmt::If(one) => {
            !crate::walk::is_main_guard(&one.test)
                && !crate::walk::is_type_checking(&one.test)
                && (has_effects(&one.body)
                    || one.elif_else_clauses.iter().any(|clause| has_effects(&clause.body)))
        }
        Stmt::Try(one) => {
            has_effects(&one.body)
                || one.handlers.iter().any(|handler| {
                    has_effects(&handler.as_except_handler().expect("there is one kind").body)
                })
                || has_effects(&one.orelse)
                || has_effects(&one.finalbody)
        }
        Stmt::With(with) => {
            with.items.iter().any(|item| item.context_expr.is_call_expr())
                || has_effects(&with.body)
        }
        Stmt::For(one) => has_effects(&one.body),
        Stmt::While(one) => has_effects(&one.body),
        _ => false,
    })
}

/// `settings.DEBUG = True` and `os.environ["A"] = "b"`
fn is_of_another(target: &Expr) -> bool {
    match target {
        Expr::Attribute(_) | Expr::Subscript(_) => true,
        Expr::Tuple(tuple) => tuple.elts.iter().any(is_of_another),
        Expr::List(list) => list.elts.iter().any(is_of_another),
        _ => false,
    }
}

/// `@app.get("/")` may note the function somewhere.
fn keeps(decorator: &Decorator) -> bool {
    let name = match &decorator.expression {
        Expr::Call(call) => &call.func,
        name => name,
    };
    let name = match name {
        Expr::Name(name) => &*name.id,
        Expr::Attribute(attribute) => &*attribute.attr.id,
        _ => return true,
    };
    // `@size.setter`
    !PLAIN_DECORATORS.contains(&name) && !matches!(name, "setter" | "getter" | "deleter")
}
