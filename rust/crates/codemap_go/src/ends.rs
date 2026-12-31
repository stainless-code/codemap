//! Where a type or an expression ends. The tree has only the places where they
//! start, and those of their brackets.

use gosyn::ast::{Expression, FieldList, FuncType};

use crate::parse::Places;

impl Places {
    /// The place after its last token.
    pub(crate) fn end(&self, expression: &Expression) -> usize {
        match expression {
            Expression::Ident(name) => self.end_of_token(name.pos),
            Expression::BasicLit(literal) => self.end_of_token(literal.pos),
            Expression::Selector(selector) => self.end_of_token(selector.sel.pos),
            Expression::Call(call) => call.pos.1 + 1,
            Expression::Index(index) => index.pos.1 + 1,
            Expression::IndexList(list) => list.pos.1 + 1,
            Expression::Slice(slice) => slice.pos.1 + 1,
            Expression::Paren(inner) => inner.pos.1 + 1,
            Expression::TypeAssert(assertion) => assertion.pos.1 + 1,
            Expression::CompositeLit(literal) => literal.val.pos.1 + 1,
            Expression::FuncLit(function) => function.body.pos.1 + 1,
            Expression::TypeStruct(one) => one.pos.1 + 1,
            Expression::TypeInterface(one) => {
                one.methods.pos.map_or_else(|| self.end_of_token(one.pos), |(_, end)| end + 1)
            }
            Expression::Ellipsis(dots) => {
                dots.elt.as_ref().map_or_else(|| self.end_of_token(dots.pos), |one| self.end(one))
            }
            Expression::Operation(operation) => {
                self.end(operation.y.as_ref().unwrap_or(&operation.x))
            }
            Expression::List(list) => list.last().map_or(0, |last| self.end(last)),
            Expression::Range(range) => self.end(&range.right),
            Expression::Star(star) => self.end(&star.right),
            Expression::TypePointer(pointer) => self.end(&pointer.typ),
            Expression::TypeMap(map) => self.end(&map.val),
            Expression::TypeArray(array) => self.end(&array.typ),
            Expression::TypeSlice(slice) => self.end(&slice.typ),
            Expression::TypeChannel(channel) => self.end(&channel.typ),
            Expression::TypeFunction(function) => self.end_of_signature(function),
        }
    }

    pub(crate) fn end_of_signature(&self, function: &FuncType) -> usize {
        self.end_of_fields(&function.result)
            .or_else(|| self.end_of_fields(&function.params))
            .unwrap_or_else(|| self.end_of_token(function.pos))
    }

    /// Nothing if there are none, not even brackets.
    pub(crate) fn end_of_fields(&self, fields: &FieldList) -> Option<usize> {
        let last = || fields.list.last().map(|last| self.end(&last.typ));
        fields.pos.map(|(_, end)| end + 1).or_else(last)
    }
}
