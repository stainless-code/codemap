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

use gosyn::ast::{Call, Expression, Field, FieldList, FuncType};
use gosyn::token::Operator;

use crate::text::type_on_one_line;
use crate::types::{element_of, field_of, key_of, result, results_of};
use crate::walk::{Local, Walk};

/// A longer way is not worth the space.
const LONGEST: usize = 200;
/// The same for a variable: the table of a test names all of its fields there, and each
/// use only takes one.
const LONGEST_OF_VARIABLE: usize = 2000;
/// Each call of a long chain asks for its object, so none goes back to the start.
const MOST_STEPS: u32 = 20;

/// The way to a part of a type that nobody knows, see [`Walk::part`].
const UNKNOWN: &str = ":?";

pub(crate) type Way = Option<Rc<str>>;

impl Walk<'_> {
    /// To the object of a call, for its row.
    pub(crate) fn way_to_object(&self, value: &Expression) -> Option<String> {
        self.way(value, MOST_STEPS).filter(|way| way.len() <= LONGEST)
    }

    pub(crate) fn way_to(&self, value: &Expression) -> Way {
        self.way(value, MOST_STEPS).filter(|way| way.len() <= LONGEST_OF_VARIABLE).map(Into::into)
    }

    /// The first, second… value of `a, b := f()`.
    pub(crate) fn way_to_part(&self, value: &Expression, part: usize) -> Way {
        match value {
            Expression::Call(_) => {
                self.way(value, MOST_STEPS).map(|way| part_of_results(&way, part).into())
            }
            // `value, ok := all[key]`
            value if part == 0 => self.way_to(value),
            _ => None,
        }
    }

    pub(crate) fn way_to_type(&self, typ: &Expression) -> Way {
        self.of_type(typ).filter(|way| way.len() <= LONGEST_OF_VARIABLE).map(Into::into)
    }

    fn way(&self, value: &Expression, steps: u32) -> Option<String> {
        let way = self.whole_way(value, steps.checked_sub(1)?)?;
        (way != UNKNOWN).then_some(way)
    }

    fn whole_way(&self, value: &Expression, steps: u32) -> Option<String> {
        match value {
            Expression::Ident(name) => match self.local(&name.name) {
                Some(Local::Variable(way) | Local::Function(way)) => {
                    way.as_deref().map(str::to_owned)
                }
                // `item(value)` makes one of this type.
                Some(Local::Type(text)) => text.as_ref().map(|text| format!(":func() {text}")),
                None => Some(name.name.clone()),
            },
            Expression::Selector(selector) => {
                Some(field_behind(self.way(&selector.x, steps)?, &selector.sel.name))
            }
            Expression::Call(call) => self.way_of_call(call, steps),
            Expression::Index(index) => Some(element_behind(self.way(&index.left, steps)?)),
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
                    Operator::Arrow => Some(element_behind(way)),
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
        let way = self.way(&call.func, steps)?;
        let results = way.strip_prefix(':').and_then(results_of);
        Some(match results.filter(|all| result(all, 1).is_none()).and_then(|all| result(all, 0)) {
            Some(only) => format!(":{only}"),
            None => format!("{way}()"),
        })
    }

    fn of_type(&self, typ: &Expression) -> Option<String> {
        self.type_text(typ).map(|text| format!(":{text}"))
    }

    /// A type as it is written, but one of the function itself with what it is made of:
    /// nobody finds it outside. Nothing for the `T` of a generic function, which can be any.
    pub(crate) fn type_text(&self, typ: &Expression) -> Option<String> {
        let below = |sign: &str, typ: &Expression| Some(format!("{sign}{}", self.type_text(typ)?));
        match typ {
            Expression::Ident(name) => match self.local(&name.name) {
                Some(Local::Type(text)) => text.as_deref().map(str::to_owned),
                Some(_) => None,
                None => Some(name.name.clone()),
            },
            Expression::Star(star) => below("*", &star.right),
            Expression::TypePointer(pointer) => below("*", &pointer.typ),
            Expression::Operation(one) if one.op == Operator::Star && one.y.is_none() => {
                below("*", &one.x)
            }
            Expression::Paren(inner) => self.type_text(&inner.expr),
            Expression::Ellipsis(dots) => match dots.elt.as_deref() {
                Some(each) => below("[]", each),
                None => Some("[]any".to_owned()),
            },
            Expression::TypeSlice(slice) => below("[]", &slice.typ),
            Expression::TypeArray(array) => {
                below(&format!("[{}]", self.text_of(&array.len)), &array.typ)
            }
            Expression::TypeMap(map) => below(&format!("map[{}]", self.part(&map.key)), &map.val),
            Expression::TypeChannel(channel) => below("chan ", &channel.typ),
            Expression::TypeStruct(one) => {
                let fields: Vec<_> =
                    one.fields.iter().map(|field| self.field_text(field)).collect();
                Some(format!("struct {{ {} }}", fields.join("; ")))
            }
            Expression::TypeFunction(function) => Some(self.function_text(function)),
            typ => Some(type_on_one_line(self.text_of(typ))),
        }
    }

    /// A part that nobody knows must not hide the others.
    fn part(&self, typ: &Expression) -> String {
        self.type_text(typ).unwrap_or_else(|| "?".to_owned())
    }

    fn field_text(&self, field: &Field) -> String {
        let names: Vec<&str> = field.name.iter().map(|name| &*name.name).collect();
        let space = if names.is_empty() { "" } else { " " };
        format!("{}{space}{}", names.join(", "), self.part(&field.typ))
    }

    /// `func() (*Store, error)`: only what it gives counts.
    pub(crate) fn function_text(&self, function: &FuncType) -> String {
        let results: Vec<_> =
            function.result.list.iter().map(|field| self.field_text(field)).collect();
        match &*results {
            [] => "func()".to_owned(),
            [only] if function.result.list[0].name.is_empty() => format!("func() {only}"),
            all => format!("func() ({})", all.join(", ")),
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

// The steps behind a type that has no name are taken at once: nobody has to look up
// anything for them, and the way stays short.

/// `.name`
fn field_behind(way: String, name: &str) -> String {
    match way.strip_prefix(':').and_then(|typ| field_of(typ, name)) {
        Some((typ, _)) => format!(":{typ}"),
        None => way + "." + name,
    }
}

/// `[]`
pub(crate) fn element_behind(way: String) -> String {
    match way.strip_prefix(':').and_then(element_of) {
        Some(typ) => format!(":{typ}"),
        None => way + "[]",
    }
}

/// `{}`
pub(crate) fn key_behind(way: String) -> String {
    match way.strip_prefix(':').and_then(key_of) {
        Some(typ) => format!(":{typ}"),
        None => way + "{}",
    }
}

/// `#1` behind a call.
fn part_of_results(way: &str, part: usize) -> String {
    let results = way.strip_prefix(':').and_then(|way| way.strip_suffix("()"));
    match results.and_then(results_of).and_then(|results| result(results, part)) {
        Some(typ) => format!(":{typ}"),
        None => format!("{way}#{part}"),
    }
}
