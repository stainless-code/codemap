//! How many ways lead through a function, and how hard it is to follow: the
//! numbers of `gocyclo` and `gocognit`. `README.md` says where they differ.

use gosyn::ast::{Expression, Operation};
use gosyn::token::Operator;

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
}

/// The operators of `a && (b || c)` in their order.
pub(crate) fn logic_of(operation: &Operation) -> Vec<Operator> {
    fn add(expression: &Expression, found: &mut Vec<Operator>) {
        match expression {
            Expression::Paren(inner) => add(&inner.expr, found),
            Expression::Operation(operation) => add_operation(operation, found),
            _ => {}
        }
    }

    fn add_operation(operation: &Operation, found: &mut Vec<Operator>) {
        // `!(a && b)` begins a new one.
        let Some(right) = &operation.y else { return };
        add(&operation.x, found);
        if is_logic(operation) {
            found.push(operation.op);
        }
        add(right, found);
    }

    let mut found = Vec::new();
    add_operation(operation, &mut found);
    found
}

pub(crate) const fn is_logic(operation: &Operation) -> bool {
    matches!(operation.op, Operator::AndAnd | Operator::OrOr)
}

/// `a && b && c` is as easy to read as `a && b`, `a && b || c` isn't.
pub(crate) fn changes_in(operators: &[Operator]) -> usize {
    operators.len().min(1) + operators.windows(2).filter(|pair| pair[0] != pair[1]).count()
}
