//! How many ways lead through a function, and how hard it is to follow. The
//! same rules as for JavaScript; `README.md` lists what they mean in Rust.

use ra_ap_syntax::ast::{self, BinaryOp, LogicOp};

#[derive(Debug, Default)]
pub(crate) struct Complexity {
    /// Ways through it, without the first.
    pub(crate) branches: u32,
    pub(crate) cognitive: u32,
    pub(crate) deepest: u32,
    depth: u32,
}

impl Complexity {
    /// An `if`, a loop and so on: the deeper it is, the harder to follow.
    pub(crate) fn structure(&mut self) {
        self.cognitive += 1 + self.depth;
    }

    pub(crate) fn enter(&mut self) {
        self.depth += 1;
        self.deepest = self.deepest.max(self.depth);
    }

    pub(crate) fn leave(&mut self) {
        self.depth -= 1;
    }

    /// `a && b || c`, with all operators in it.
    pub(crate) fn logic(&mut self, expression: &ast::BinExpr) {
        let mut last = None;
        each_operator(expression, &mut |operator| {
            self.branches += 1;
            self.cognitive += u32::from(last != Some(operator));
            last = Some(operator);
        });
    }
}

pub(crate) fn logic_of(expression: &ast::BinExpr) -> Option<LogicOp> {
    match expression.op_kind()? {
        BinaryOp::LogicOp(operator) => Some(operator),
        _ => None,
    }
}

fn each_operator(expression: &ast::BinExpr, found: &mut impl FnMut(LogicOp)) {
    let Some(operator) = logic_of(expression) else { return };
    if let Some(ast::Expr::BinExpr(left)) = expression.lhs() {
        each_operator(&left, found);
    }
    found(operator);
    if let Some(ast::Expr::BinExpr(right)) = expression.rhs() {
        each_operator(&right, found);
    }
}
