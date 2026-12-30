//! What a function without a written return type gives back, if it has one
//! `return` with something that can be followed.

use oxc::ast::ast::{
    CallExpression, CatchParameter, Expression, MemberExpression, VariableDeclarator,
};
use rustc_hash::FxHashSet;

use crate::ast::{FunctionValue, arrow_expression, first_argument};
use crate::context::Context;
use crate::patterns::Pattern;
use crate::value_type::Step;
use crate::value_types::{InsideFunction, MEMBER_NAMES, Names, value_type_of};

#[derive(Default)]
pub(crate) struct FunctionResults<'a> {
    open: Vec<OpenFunction<'a>>,
    overloaded: FxHashSet<(Option<u32>, &'a str)>,
}

struct OpenFunction<'a> {
    names: Names<'a, 'a>,
    declared: Vec<Declared<'a>>,
    returned: Returned<'a>,
}

#[derive(Clone, Copy)]
enum Returned<'a> {
    Nothing,
    Once(&'a Expression<'a>),
    Unknown,
}

enum Declared<'a> {
    Name(&'a str),
    Pattern(Pattern<'a>),
}

impl<'a> FunctionResults<'a> {
    pub(crate) fn enter(&mut self, cx: &Context<'a>, function: FunctionValue<'a>) {
        let symbol = cx.notes(function.address()).symbol;
        let is_member =
            symbol.is_some_and(|symbol| cx.rows.symbols[symbol as usize].class_scope_id.is_some());
        let returned = match function {
            FunctionValue::Arrow(arrow) => arrow_expression(arrow),
            FunctionValue::Function(_) => None,
        };
        self.open.push(OpenFunction {
            names: if is_member { MEMBER_NAMES } else { cx.names_here() },
            declared: Vec::new(),
            returned: returned.map_or(Returned::Nothing, Returned::Once),
        });
    }

    pub(crate) fn exit(&mut self, cx: &mut Context<'a>, function: FunctionValue<'a>) {
        let Some(open) = self.open.pop() else { return };
        let Some(symbol) = cx.notes(function.address()).symbol else { return };
        let row = &cx.rows.symbols[symbol as usize];
        if self.overloaded.contains(&(row.scope_local_id, row.name)) {
            cx.symbol_mut(symbol).value_type = None;
            return;
        }
        let Returned::Once(returned) = open.returned else { return };
        if function.return_type().is_some() || function.is_generator() {
            return;
        }
        let mut inside = InsideFunction::with_types(function.type_parameters());
        for param in function.params().iter() {
            add_pattern(cx, &mut inside, Pattern::Param(param));
        }
        for declared in open.declared {
            match declared {
                Declared::Name(name) => inside.add(name, None),
                Declared::Pattern(pattern) => add_pattern(cx, &mut inside, pattern),
            }
        }
        let names = Names { inside: Some(&inside), ..open.names };
        let mut value = value_type_of(cx, returned, names);
        if function.is_async() {
            value = value
                .and_then(|value| value.step(Step::Await, cx.arena))
                .and_then(|value| value.step(Step::Promise, cx.arena));
        }
        cx.symbol_mut(symbol).value_type = value;
    }

    pub(crate) fn returns(&mut self, value: Option<&'a Expression<'a>>) {
        if let Some(open) = self.open.last_mut() {
            open.returned = match (open.returned, value) {
                (Returned::Nothing, Some(value)) => Returned::Once(value),
                _ => Returned::Unknown,
            };
        }
    }

    pub(crate) fn declare_name(&mut self, name: Option<&'a str>) {
        self.declare(name.map(Declared::Name));
    }

    pub(crate) fn declare_variable(&mut self, variable: &'a VariableDeclarator<'a>) {
        self.declare(Some(Declared::Pattern(Pattern::Variable(variable))));
    }

    pub(crate) fn declare_error(&mut self, param: &'a CatchParameter<'a>) {
        self.declare(Some(Declared::Pattern(Pattern::Catch(param))));
    }

    fn declare(&mut self, declared: Option<Declared<'a>>) {
        if let Some(open) = self.open.last_mut() {
            open.declared.extend(declared);
        }
    }

    pub(crate) fn note_signature(&mut self, cx: &Context<'a>, name: Option<&'a str>) {
        self.overloaded.extend(name.map(|name| (Some(cx.scopes.lookup_id()), name)));
    }
}

fn add_pattern<'a>(cx: &Context<'a>, inside: &mut InsideFunction<'a>, pattern: Pattern<'a>) {
    for binding in pattern.bindings(cx) {
        inside.add(binding.name, Some((binding, pattern)));
    }
}

/// `load().then((shop) => …)`: the callback gets what the promise holds.
pub(crate) fn note_then_callback<'a>(cx: &mut Context<'a>, call: &'a CallExpression<'a>) {
    let callee = match call.callee.as_member_expression() {
        Some(MemberExpression::StaticMemberExpression(member))
            if member.property.name == "then" =>
        {
            &member.object
        }
        Some(MemberExpression::PrivateFieldExpression(member)) if member.field.name == "then" => {
            &member.object
        }
        _ => return,
    };
    let Some(callback) = first_argument(&call.arguments).and_then(FunctionValue::of) else {
        return;
    };
    let value = value_type_of(cx, callee, cx.names_here())
        .and_then(|value| value.step(Step::Await, cx.arena));
    if let (Some(value), Some(params)) = (value, callback.params().address()) {
        cx.then_values.insert(params, value);
    }
}
