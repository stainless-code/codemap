//! Who calls what, by the names in the code.

use oxc::ast::ast::{Argument, Expression, MemberExpression};
use oxc::span::{GetSpan, Span};

use codemap_text::count;

use crate::ast::{Unwrapped, dotted_name, identifier, unwrap_chain, unwrap_types};
use crate::context::{Context, columns};
use crate::rows::{CallRow, Provenance};
use crate::symbols::json_string;
use crate::value_types::value_type_of;

struct Callee<'a> {
    name: &'a str,
    span: Span,
    is_method_call: bool,
    /// What the name can't say is written down as the type of this.
    receiver: Option<&'a Expression<'a>>,
}

/// A call or a `new`.
pub(crate) struct Call<'a> {
    pub callee: &'a Expression<'a>,
    pub arguments: &'a [Argument<'a>],
    pub is_optional: bool,
    pub is_new: bool,
}

impl<'a> Context<'a> {
    pub(crate) fn record_call(&mut self, call: &Call<'a>) {
        let Some(callee) = self.callee(call.callee) else { return };
        let caller = self.scopes.caller();
        let caller_scope = match self.scopes.path(self.arena) {
            "" => "<module>",
            path => path,
        };
        let is_optional_member = unwrap_types(call.callee)
            .as_member_expression()
            .is_some_and(MemberExpression::optional);
        let is_optional_call =
            matches!(call.callee, Expression::CallExpression(callee) if callee.optional);
        let is_on_own_class = callee.name.starts_with("this.") || callee.name.starts_with("super.");
        let (start, column_end) = columns(&self.lines, callee.span);
        let row = CallRow {
            caller_name: caller.map_or("<module>", |caller| caller.name),
            caller_scope,
            callee_name: callee.name,
            line_start: start.line,
            column_start: start.column,
            column_end,
            args_count: (!call.arguments.iter().any(Argument::is_spread))
                .then(|| count(call.arguments.len())),
            is_method_call: callee.is_method_call,
            is_constructor_call: call.is_new,
            is_optional_chain: call.is_optional || is_optional_member || is_optional_call,
            is_optional_member,
            provenance: Provenance::Ast,
            caller_symbol_index: caller.and_then(|caller| caller.symbol),
            this_class: self.this_class.current().filter(|_| is_on_own_class),
            scope_local_id: Some(self.scopes.lookup_id()),
            receiver_type: callee
                .receiver
                .and_then(|receiver| value_type_of(self, receiver, self.names_here())),
        };
        self.rows.calls.push(row);
    }

    fn callee(&self, expression: &'a Expression<'a>) -> Option<Callee<'a>> {
        let member = match unwrap_chain(unwrap_types(expression)) {
            Unwrapped::Member(member) => member,
            Unwrapped::Other(Expression::Identifier(identifier)) => {
                return (!identifier.name.is_empty()).then(|| Callee {
                    name: identifier.name.as_str(),
                    span: identifier.span,
                    is_method_call: false,
                    receiver: None,
                });
            }
            _ => return None,
        };
        let object = member.object();
        let mut name = String::new();
        let is_in_name = self.write_path(object, &mut name);
        let key = match dotted_name(member) {
            Some((key, span, _)) => Some((key, span)),
            None => self.key_in_brackets(member),
        };
        if let Some((key, span)) = key.filter(|(key, _)| !key.is_empty()) {
            name.push('.');
            name.push_str(key);
            let receiver = (!is_in_name).then_some(object);
            return Some(Callee { name: self.keep(&name), span, is_method_call: true, receiver });
        }
        let MemberExpression::ComputedMemberExpression(computed) = member else { return None };
        self.write_key(&computed.expression, &mut name)?;
        Some(Callee {
            name: self.keep(&name),
            span: computed.expression.span(),
            is_method_call: true,
            receiver: Some(object),
        })
    }

    /// `api.users` for the object of `api.users.save()`. Says whether that is all
    /// there is to know about it.
    fn write_path(&self, expression: &'a Expression<'a>, out: &mut String) -> bool {
        let node = unwrap_chain(expression);
        if let Unwrapped::Member(member) = node {
            let key = match dotted_name(member) {
                Some((name, _, is_private)) => Some((name, is_private)),
                None => self.key_in_brackets(member).map(|(name, _)| (name, false)),
            };
            if let Some((name, is_private)) = key.filter(|(name, _)| !name.is_empty()) {
                let is_in_name = self.write_path(member.object(), out);
                out.push('.');
                out.push_str(name);
                return is_in_name && !is_private;
            }
        }
        self.write_receiver(node, out)
    }

    fn write_receiver(&self, node: Unwrapped<'a>, out: &mut String) -> bool {
        match node {
            Unwrapped::Other(Expression::Identifier(identifier)) => {
                out.push_str(identifier.name.as_str());
                return true;
            }
            Unwrapped::Other(Expression::ThisExpression(_)) => {
                out.push_str("this");
                return true;
            }
            Unwrapped::Other(Expression::Super(_)) => {
                out.push_str("super");
                return true;
            }
            Unwrapped::Other(Expression::NewExpression(new)) => {
                out.push_str("new ");
                out.push_str(identifier(&new.callee).unwrap_or("*"));
                out.push_str("()");
            }
            Unwrapped::Call(call) => {
                let name = match unwrap_chain(&call.callee) {
                    Unwrapped::Other(Expression::Identifier(identifier)) => {
                        Some(identifier.name.as_str())
                    }
                    Unwrapped::Member(member) => match dotted_name(member) {
                        Some((name, ..)) => Some(name),
                        None => self.key_in_brackets(member).map(|(name, _)| name),
                    },
                    _ => None,
                };
                out.push_str(name.unwrap_or("*"));
                out.push_str("()");
            }
            _ => out.push('*'),
        }
        false
    }

    /// `[key]`, `["a.b"]` or `[*]`. Nothing for a number and the like.
    fn write_key(&self, key: &'a Expression<'a>, out: &mut String) -> Option<()> {
        let written = match self.string_text(key) {
            Some(text) if text.starts_with('#') => return None,
            Some(text) => json_string(text),
            None if key.is_literal() => return None,
            None => match key {
                Expression::Identifier(identifier) => identifier.name.to_string(),
                _ => match key.as_member_expression() {
                    Some(member) => match (identifier(member.object()), dotted_name(member)) {
                        (Some("Symbol"), _) => return None,
                        (Some(object), Some((name, ..))) => format!("{object}.{name}"),
                        _ => "*".to_owned(),
                    },
                    None => "*".to_owned(),
                },
            },
        };
        out.push('[');
        out.push_str(&written);
        out.push(']');
        Some(())
    }
}
