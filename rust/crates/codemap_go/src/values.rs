//! What a variable holds, as far as the code around it says it. `client.Send()`
//! means something only for somebody who knows what `client` is.
//!
//! Which type that is depends on other files. So this writes down only the way to
//! it, for example `NewClient()#0.pool[]`, and linking walks it:
//!
//! - It begins with a name of the package, `store.New` for one of another package,
//!   or `:` and a type as it is written.
//! - `.name` is a field or a method, `()` what a call gives, `#0` its first value.
//! - `[]` is what an index gives, or the second variable of a `range`, `{}` the first
//!   one of a `range`.

use std::rc::Rc;

use gosyn::ast::{Call, Expression, FieldList};
use gosyn::token::Operator;

use crate::text::on_one_line;
use crate::walk::{Local, Walk};

/// A longer way is not worth the space.
const LONGEST: usize = 200;
/// Each call of a long chain asks for its object, so none goes back to the start.
const MOST_STEPS: u32 = 20;

pub(crate) type Way = Option<Rc<str>>;

impl Walk<'_> {
    pub(crate) fn way_to(&self, value: &Expression) -> Way {
        self.way(value, MOST_STEPS).filter(|way| way.len() <= LONGEST).map(Into::into)
    }

    /// The first, second… value of `a, b := f()`.
    pub(crate) fn way_to_part(&self, value: &Expression, part: usize) -> Way {
        match value {
            Expression::Call(_) => {
                self.way(value, MOST_STEPS).map(|way| format!("{way}#{part}").into())
            }
            // `value, ok := all[key]`
            value if part == 0 => self.way_to(value),
            _ => None,
        }
    }

    pub(crate) fn way_to_type(&self, typ: &Expression) -> Way {
        self.of_type(typ).filter(|way| way.len() <= LONGEST).map(Into::into)
    }

    fn way(&self, value: &Expression, steps: u32) -> Option<String> {
        let steps = steps.checked_sub(1)?;
        match value {
            Expression::Ident(name) => match self.local(&name.name) {
                Some(Local::Variable(way)) => way.as_deref().map(str::to_owned),
                Some(Local::Declared) => None,
                None => Some(name.name.clone()),
            },
            Expression::Selector(selector) => {
                let name = &selector.sel.name;
                Some(format!("{}.{name}", self.way(&selector.x, steps)?))
            }
            Expression::Call(call) => self.way_of_call(call, steps),
            Expression::Index(index) => Some(format!("{}[]", self.way(&index.left, steps)?)),
            Expression::Slice(slice) => self.way(&slice.left, steps),
            Expression::Paren(inner) => self.way(&inner.expr, steps),
            Expression::Star(star) => self.way(&star.right, steps),
            Expression::CompositeLit(literal) => self.of_type(&literal.typ),
            Expression::TypeAssert(assertion) => self.of_type(assertion.right.as_deref()?),
            Expression::Operation(operation) if operation.y.is_none() => {
                let way = self.way(&operation.x, steps)?;
                match operation.op {
                    Operator::And | Operator::Star => Some(way),
                    // What comes out of a channel.
                    Operator::Arrow => Some(format!("{way}[]")),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    fn way_of_call(&self, call: &Call, steps: u32) -> Option<String> {
        if let Expression::Ident(name) = &*call.func
            && self.local(&name.name).is_none()
        {
            match (&*name.name, call.args.first()) {
                ("new" | "make", Some(typ)) => return self.of_type(typ),
                ("append", Some(list)) => return self.way(list, steps),
                _ => {}
            }
        }
        // `(*Store)(nil)`
        if let Expression::Paren(inner) = &*call.func
            && matches!(
                &*inner.expr,
                Expression::Star(_) | Expression::TypePointer(_) | Expression::Operation(_)
            )
        {
            return self.of_type(&inner.expr);
        }
        Some(format!("{}()", self.way(&call.func, steps)?))
    }

    fn of_type(&self, typ: &Expression) -> Option<String> {
        // The type `T` of a generic function can be any.
        let is_local = self.names_local_type(typ);
        (!is_local).then(|| match typ {
            Expression::Ellipsis(dots) => {
                let each = dots.elt.as_ref().map_or("any", |each| self.text_of(each));
                format!(":[]{}", on_one_line(each))
            }
            typ => format!(":{}", on_one_line(self.text_of(typ))),
        })
    }

    fn names_local_type(&self, typ: &Expression) -> bool {
        match typ {
            Expression::Ident(name) => self.local(&name.name).is_some(),
            Expression::Star(star) => self.names_local_type(&star.right),
            Expression::Paren(inner) => self.names_local_type(&inner.expr),
            Expression::Operation(operation) => self.names_local_type(&operation.x),
            Expression::TypePointer(pointer) => self.names_local_type(&pointer.typ),
            Expression::TypeSlice(slice) => self.names_local_type(&slice.typ),
            Expression::TypeArray(array) => self.names_local_type(&array.typ),
            Expression::TypeMap(map) => self.names_local_type(&map.val),
            Expression::TypeChannel(channel) => self.names_local_type(&channel.typ),
            _ => false,
        }
    }

    /// The parameters, the results and the receiver of a function.
    pub(crate) fn bind_fields(&mut self, fields: &FieldList) {
        for field in &fields.list {
            let way = self.way_to_type(&field.typ);
            for name in &field.name {
                self.bind(name.pos, Local::Variable(way.clone()));
            }
        }
    }
}
