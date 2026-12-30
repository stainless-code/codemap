//! How many ways lead through a function, and how hard it is to follow.

use oxc::allocator::{Address, UnstableAddress};
use oxc::ast::ast::{Expression, IfStatement, LogicalExpression, LogicalOperator, Statement};
use oxc::span::{GetSpan, SPAN, Span};
use rustc_hash::FxHashSet;

use crate::rows::SymbolRow;

#[derive(Default)]
pub(crate) struct Complexity {
    functions: Vec<OpenFunction>,
    else_ifs: FxHashSet<Address>,
    /// Parts of a longer `a && b && c`, which counts once.
    chained: FxHashSet<Address>,
}

struct OpenFunction {
    symbol: Option<u32>,
    count: u32,
    depth: u32,
    deepest: u32,
    cognitive: u32,
    /// The bodies around the walk.
    nested_parts: Vec<NestedParts>,
}

/// What a statement nests: at most a body and an `else`.
pub(crate) type NestedParts = [Span; 2];

pub(crate) const NOTHING: Span = SPAN;

impl Complexity {
    pub(crate) fn enter_function(&mut self, symbol: Option<u32>) {
        self.functions.push(OpenFunction {
            symbol,
            count: 1,
            depth: 0,
            deepest: 0,
            cognitive: 0,
            nested_parts: Vec::new(),
        });
    }

    pub(crate) fn exit_function(&mut self, symbols: &mut [SymbolRow<'_>]) {
        let Some(function) = self.functions.pop() else { return };
        let Some(symbol) = function.symbol else { return };
        let row = &mut symbols[symbol as usize];
        row.complexity = Some(function.count);
        row.nesting_depth = Some(function.deepest);
        row.cognitive_complexity = Some(function.cognitive);
    }

    pub(crate) fn enter_nested(&mut self, start: u32, parts: NestedParts) {
        let Some(function) = self.functions.last_mut() else { return };
        function.count_structure(start);
        function.nested_parts.push(parts);
        function.enter_nest();
        function.count += 1;
    }

    pub(crate) fn exit_nested(&mut self) {
        let Some(function) = self.functions.last_mut() else { return };
        function.nested_parts.pop();
        function.exit_nest();
    }

    pub(crate) fn enter_if(&mut self, node: &IfStatement<'_>) {
        let is_else_if = self.else_ifs.contains(&node.unstable_address());
        if let Some(Statement::IfStatement(next)) = &node.alternate {
            self.else_ifs.insert(next.unstable_address());
        }
        let Some(function) = self.functions.last_mut() else { return };
        if is_else_if {
            function.cognitive += 1;
        } else {
            function.count_structure(node.span.start);
        }
        let mut parts = [node.consequent.span(), NOTHING];
        match &node.alternate {
            None | Some(Statement::IfStatement(_)) => {}
            Some(alternate) => {
                function.cognitive += 1;
                parts[1] = alternate.span();
            }
        }
        function.nested_parts.push(parts);
        if !is_else_if {
            function.enter_nest();
        }
        function.count += 1;
    }

    pub(crate) fn exit_if(&mut self, node: &IfStatement<'_>) {
        let is_else_if = self.else_ifs.remove(&node.unstable_address());
        let Some(function) = self.functions.last_mut() else { return };
        function.nested_parts.pop();
        if !is_else_if {
            function.exit_nest();
        }
    }

    pub(crate) fn enter_switch(&mut self, start: u32, cases: Span) {
        let Some(function) = self.functions.last_mut() else { return };
        function.count_structure(start);
        function.nested_parts.push([cases, NOTHING]);
    }

    pub(crate) fn exit_switch(&mut self) {
        if let Some(function) = self.functions.last_mut() {
            function.nested_parts.pop();
        }
    }

    pub(crate) fn enter_case(&mut self) {
        if let Some(function) = self.functions.last_mut() {
            function.count += 1;
        }
    }

    pub(crate) fn labelled_jump(&mut self) {
        if let Some(function) = self.functions.last_mut() {
            function.cognitive += 1;
        }
    }

    pub(crate) fn logical(&mut self, node: &LogicalExpression<'_>) {
        let Self { functions, chained, .. } = self;
        let is_chained = chained.contains(&node.unstable_address());
        let mut last = None;
        let mut changes = 0;
        if !is_chained {
            each_operator(node, chained, &mut |operator| {
                if operator != LogicalOperator::Coalesce && last != Some(operator) {
                    changes += 1;
                }
                last = Some(operator);
            });
        }
        if let Some(function) = functions.last_mut() {
            function.count += 1;
            function.cognitive += changes;
        }
    }
}

impl OpenFunction {
    /// What breaks the flow counts more the deeper it is nested.
    fn count_structure(&mut self, at: u32) {
        let is_around =
            |parts: &&NestedParts| parts.iter().any(|part| part.start <= at && at < part.end);
        let level = self.nested_parts.iter().filter(is_around).count();
        self.cognitive += 1 + codemap_text::count(level);
    }

    fn enter_nest(&mut self) {
        self.depth += 1;
        self.deepest = self.deepest.max(self.depth);
    }

    fn exit_nest(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }
}

fn each_operator(
    node: &LogicalExpression<'_>,
    chained: &mut FxHashSet<Address>,
    found: &mut impl FnMut(LogicalOperator),
) {
    chained.insert(node.unstable_address());
    if let Some(left) = logical_in(&node.left) {
        each_operator(left, chained, found);
    }
    found(node.operator);
    if let Some(right) = logical_in(&node.right) {
        each_operator(right, chained, found);
    }
}

fn logical_in<'t, 'a>(mut node: &'t Expression<'a>) -> Option<&'t LogicalExpression<'a>> {
    loop {
        node = match node {
            Expression::TSAsExpression(inner) => &inner.expression,
            Expression::TSSatisfiesExpression(inner) => &inner.expression,
            Expression::TSNonNullExpression(inner) => &inner.expression,
            Expression::TSTypeAssertion(inner) => &inner.expression,
            Expression::TSInstantiationExpression(inner) => &inner.expression,
            Expression::LogicalExpression(logical) => return Some(logical),
            _ => return None,
        };
    }
}
