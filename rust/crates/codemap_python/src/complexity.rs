//! How many ways lead through a function, and how hard it is to follow. The
//! same rules as for JavaScript; `README.md` lists what they mean in Python.

use ruff_python_ast::{BoolOp, ExprBoolOp};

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

    /// `a and b or c`, with all operators in it.
    pub(crate) fn logic(&mut self, expression: &ExprBoolOp) {
        let mut last = None;
        each_operator(expression, &mut |operator| {
            self.branches += 1;
            self.cognitive += u32::from(last != Some(operator));
            last = Some(operator);
        });
    }
}

fn each_operator(expression: &ExprBoolOp, found: &mut impl FnMut(BoolOp)) {
    for (at, value) in expression.values.iter().enumerate() {
        if at > 0 {
            found(expression.op);
        }
        if let Some(inner) = value.as_bool_op_expr() {
            each_operator(inner, found);
        }
    }
}
