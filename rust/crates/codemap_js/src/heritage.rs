//! `extends` and `implements`.

use oxc::ast::ast::{
    BinaryOperator, Class, Expression, TSInterfaceDeclaration, TSTypeName,
    TSTypeParameterInstantiation,
};
use oxc::span::{GetSpan, Span};

use crate::ast::dotted_name;
use crate::context::Context;
use crate::rows::{HeritageResolution, Relation, SymbolKind, TypeHeritageRow};
use crate::type_text::write_type_name;

/// The class or interface that has them.
#[derive(Clone, Copy)]
pub(crate) struct Child<'a> {
    pub name: &'a str,
    pub kind: SymbolKind,
    pub line_start: u32,
    pub scope_local_id: u32,
    pub class_scope_id: u32,
}

struct Base<'a> {
    simple_name: &'a str,
    qualified_name: Option<&'a str>,
    type_args: Option<&'a str>,
    is_expression: bool,
}

impl<'a> Context<'a> {
    pub(crate) fn record_interface_heritage(
        &mut self,
        child: Child<'a>,
        interface: &'a TSInterfaceDeclaration<'a>,
    ) {
        for heritage in &interface.extends {
            let given = heritage.type_arguments.as_deref();
            self.record_named_base(
                child,
                Relation::Extends,
                &heritage.type_name,
                heritage.span,
                given,
            );
        }
    }

    pub(crate) fn record_class_heritage(&mut self, child: Child<'a>, class: &'a Class<'a>) {
        if let Some(heritage) = &class.heritage
            && !heritage.expression.span().is_empty()
        {
            let given = heritage.type_arguments.as_deref();
            let base = self.expression_base(&heritage.expression, given);
            self.push_heritage(child, Relation::Extends, &base);
        }
        for heritage in &class.implements {
            let given = heritage.type_arguments.as_deref();
            self.record_named_base(
                child,
                Relation::Implements,
                &heritage.expression,
                heritage.span,
                given,
            );
        }
    }

    fn record_named_base(
        &mut self,
        child: Child<'a>,
        relation: Relation,
        name: &'a TSTypeName<'a>,
        around: Span,
        given: Option<&'a TSTypeParameterInstantiation<'a>>,
    ) {
        let span = name.span();
        // For code that oxc can't read, it makes up a name outside of the text.
        if span.is_empty() || span.start < around.start || span.end > around.end {
            return;
        }
        let base = match name {
            TSTypeName::IdentifierReference(identifier) => {
                self.simple_base(identifier.name.as_str(), given)
            }
            TSTypeName::QualifiedName(qualified) => {
                let mut text = String::new();
                if write_type_name(name, &mut text) {
                    Some(qualified_base(self.keep(&text), qualified.right.name.as_str()))
                } else {
                    Some(Base::unknown(qualified.right.name.as_str()))
                }
            }
            TSTypeName::ThisExpression(_) => None,
        };
        self.push_heritage(child, relation, &base.unwrap_or_else(|| Base::unknown("(expression)")));
    }

    fn simple_base(
        &self,
        name: &'a str,
        given: Option<&'a TSTypeParameterInstantiation<'a>>,
    ) -> Option<Base<'a>> {
        (!name.is_empty()).then(|| Base {
            simple_name: name,
            qualified_name: None,
            type_args: self.type_arguments_text(given),
            is_expression: false,
        })
    }

    fn expression_base(
        &self,
        expression: &'a Expression<'a>,
        given: Option<&'a TSTypeParameterInstantiation<'a>>,
    ) -> Base<'a> {
        let expression = without_parentheses(expression);
        let known = match expression {
            Expression::Identifier(identifier) => self.simple_base(identifier.name.as_str(), given),
            _ => expression.as_member_expression().and_then(dotted_name).and_then(|(last, ..)| {
                let mut text = String::new();
                write_member_path(expression, &mut text)
                    .then(|| qualified_base(self.keep(&text), last))
            }),
        };
        known.unwrap_or_else(|| {
            Base::unknown(best_effort_name(expression).unwrap_or("(expression)"))
        })
    }

    fn push_heritage(&mut self, child: Child<'a>, relation: Relation, base: &Base<'a>) {
        let is_qualified = base.qualified_name.is_some() && !base.is_expression;
        self.rows.type_heritage.push(TypeHeritageRow {
            child_name: child.name,
            child_kind: child.kind,
            child_line_start: child.line_start,
            child_scope_local_id: child.scope_local_id,
            child_class_scope_id: child.class_scope_id,
            relation,
            base_simple_name: base.simple_name,
            base_qualified_name: base.qualified_name,
            resolution_kind: if is_qualified {
                HeritageResolution::QualifiedUnresolved
            } else {
                HeritageResolution::Unresolved
            },
            type_args: base.type_args,
        });
    }
}

impl<'a> Base<'a> {
    const fn unknown(simple_name: &'a str) -> Self {
        Self {
            simple_name,
            qualified_name: Some("(expression)"),
            type_args: None,
            is_expression: true,
        }
    }
}

const fn qualified_base<'a>(path: &'a str, last: &'a str) -> Base<'a> {
    Base { simple_name: last, qualified_name: Some(path), type_args: None, is_expression: false }
}

fn without_parentheses<'a>(mut node: &'a Expression<'a>) -> &'a Expression<'a> {
    while let Expression::ParenthesizedExpression(inner) = node {
        node = &inner.expression;
    }
    node
}

/// `React.Component`
fn write_member_path(node: &Expression<'_>, out: &mut String) -> bool {
    if let Expression::Identifier(identifier) = node {
        out.push_str(identifier.name.as_str());
        return !identifier.name.is_empty();
    }
    let Some(member) = node.as_member_expression() else { return false };
    let Some((name, ..)) = dotted_name(member) else { return false };
    write_member_path(member.object(), out) && {
        out.push('.');
        out.push_str(name);
        !name.is_empty()
    }
}

fn best_effort_name<'a>(node: &'a Expression<'a>) -> Option<&'a str> {
    match without_parentheses(node) {
        Expression::Identifier(identifier) => Some(identifier.name.as_str()),
        Expression::BinaryExpression(union) if union.operator == BinaryOperator::BitwiseOR => {
            best_effort_name(&union.left)
        }
        node => node.as_member_expression().and_then(dotted_name).map(|(name, ..)| name),
    }
}
