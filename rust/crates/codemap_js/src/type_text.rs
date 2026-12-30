//! Types and signatures as short text. What they can't say in it is left out.

use oxc::ast::ast::{
    Expression, TSSignature, TSTupleElement, TSType, TSTypeName, TSTypeParameter,
    TSTypeParameterDeclaration, TSTypeParameterInstantiation, TSTypeQueryExprName, UnaryOperator,
};

use crate::ast::{FunctionValue, Param, Params, binding_name};
use crate::context::Context;

impl<'a> Context<'a> {
    pub(crate) fn type_text(&self, node: &'a TSType<'a>) -> Option<&'a str> {
        if let Some(keyword) = keyword(node) {
            return Some(keyword);
        }
        if let TSType::TSTypeReference(reference) = node
            && let TSTypeName::IdentifierReference(identifier) = &reference.type_name
            && reference.type_arguments.is_none()
        {
            return Some(identifier.name.as_str()).filter(|name| !name.is_empty());
        }
        let mut text = String::new();
        write_type(node, &mut text).then(|| self.keep(&text))
    }

    /// `, `-separated types, for behind a name.
    pub(crate) fn type_arguments_text(
        &self,
        given: Option<&'a TSTypeParameterInstantiation<'a>>,
    ) -> Option<&'a str> {
        let mut text = String::new();
        write_list(&given?.params, ", ", &mut text).then(|| self.keep(&text))
    }

    /// The text of a literal that a constant holds.
    pub(crate) fn literal_value(&self, init: Option<&'a Expression<'a>>) -> Option<&'a str> {
        let mut node = init?;
        node = match node {
            Expression::TSAsExpression(inner) => &inner.expression,
            Expression::TSSatisfiesExpression(inner) => &inner.expression,
            Expression::TSTypeAssertion(inner) => &inner.expression,
            _ => node,
        };
        if let Expression::UnaryExpression(unary) = node
            && unary.operator == UnaryOperator::UnaryNegation
            && let Expression::NumericLiteral(literal) = &unary.argument
        {
            return Some(self.number(-literal.value));
        }
        self.literal_text(node).or_else(|| self.string_text(node))
    }

    /// `(a, b) => string`, or the type of a property.
    pub(crate) fn member_type_text(&self, member: &'a TSSignature<'a>) -> Option<&'a str> {
        let method = match member {
            TSSignature::TSPropertySignature(property) => {
                return self.type_text(&property.type_annotation.as_ref()?.type_annotation);
            }
            TSSignature::TSMethodSignature(method) => method,
            _ => return None,
        };
        let mut text = String::from("(");
        for (at, param) in
            Params::of(method.this_param.as_deref(), &method.params).iter().enumerate()
        {
            if at > 0 {
                text.push_str(", ");
            }
            text.push_str(if matches!(param, Param::Rest(_)) { "..." } else { param_name(param) });
        }
        text.push(')');
        if let Some(returned) = &method.return_type {
            let before = text.len();
            text.push_str(" => ");
            if !write_type(&returned.type_annotation, &mut text) {
                text.truncate(before);
            }
        }
        Some(self.keep(&text))
    }
}

/// `T extends string = 'a'`
pub(crate) fn write_type_parameter(parameter: &TSTypeParameter<'_>, out: &mut String) {
    out.push_str(parameter.name.name.as_str());
    for (word, node) in [(" extends ", &parameter.constraint), (" = ", &parameter.default)] {
        let before = out.len();
        out.push_str(word);
        if !node.as_ref().is_some_and(|node| write_type(node, out)) {
            out.truncate(before);
        }
    }
}

/// `<T extends string, U>`
pub(crate) fn write_type_parameters(
    parameters: Option<&TSTypeParameterDeclaration<'_>>,
    out: &mut String,
) {
    let Some(parameters) = parameters.filter(|parameters| !parameters.params.is_empty()) else {
        return;
    };
    out.push('<');
    for (at, parameter) in parameters.params.iter().enumerate() {
        if at > 0 {
            out.push_str(", ");
        }
        write_type_parameter(parameter, out);
    }
    out.push('>');
}

/// `name<T>(a, b): string`
pub(crate) fn write_function(name: &str, function: FunctionValue<'_>, out: &mut String) {
    out.push_str(name);
    write_type_parameters(function.type_parameters(), out);
    write_parameters(function.params(), out);
    if let Some(returned) = function.return_type() {
        let before = out.len();
        out.push_str(": ");
        if !write_type(returned, out) {
            out.truncate(before);
        }
    }
}

pub(crate) fn write_parameters(params: Params<'_>, out: &mut String) {
    out.push('(');
    for (at, param) in params.iter().enumerate() {
        if at > 0 {
            out.push_str(", ");
        }
        out.push_str(param_name(param));
    }
    out.push(')');
}

fn param_name(param: Param<'_>) -> &str {
    let name = match param {
        Param::This(_) => Some("this"),
        Param::Named(parameter) if parameter.has_modifier() => None,
        Param::Named(parameter) => binding_name(&parameter.pattern),
        Param::Rest(parameter) => binding_name(&parameter.rest.argument),
    };
    name.unwrap_or("...")
}

const fn keyword(node: &TSType<'_>) -> Option<&'static str> {
    Some(match node {
        TSType::TSStringKeyword(_) => "string",
        TSType::TSNumberKeyword(_) => "number",
        TSType::TSBooleanKeyword(_) => "boolean",
        TSType::TSVoidKeyword(_) => "void",
        TSType::TSNullKeyword(_) => "null",
        TSType::TSUndefinedKeyword(_) => "undefined",
        TSType::TSAnyKeyword(_) => "any",
        TSType::TSNeverKeyword(_) => "never",
        TSType::TSUnknownKeyword(_) => "unknown",
        TSType::TSObjectKeyword(_) => "object",
        TSType::TSBigIntKeyword(_) => "bigint",
        TSType::TSSymbolKeyword(_) => "symbol",
        TSType::TSThisType(_) => "this",
        _ => return None,
    })
}

/// Writes nothing and says so if the type has no short text.
pub(crate) fn write_type(node: &TSType<'_>, out: &mut String) -> bool {
    if let Some(keyword) = keyword(node) {
        out.push_str(keyword);
        return true;
    }
    let start = out.len();
    let is_written = match node {
        TSType::TSTypeReference(reference) => {
            write_type_name(&reference.type_name, out) && {
                if let Some(given) = &reference.type_arguments {
                    let before = out.len();
                    out.push('<');
                    if write_list(&given.params, ", ", out) {
                        out.push('>');
                    } else {
                        out.truncate(before);
                    }
                }
                true
            }
        }
        TSType::TSArrayType(array) => {
            write_type(&array.element_type, out) && {
                out.push_str("[]");
                true
            }
        }
        TSType::TSUnionType(union) => write_list(&union.types, " | ", out),
        TSType::TSIntersectionType(intersection) => write_list(&intersection.types, " & ", out),
        TSType::TSTupleType(tuple) => {
            out.push('[');
            let elements = tuple.element_types.iter().filter_map(TSTupleElement::as_ts_type);
            write_list(elements, ", ", out);
            out.push(']');
            true
        }
        TSType::TSTypeQuery(query) => {
            out.push_str("typeof ");
            write_queried(&query.expr_name, out)
        }
        TSType::TSTypeOperatorType(operator) => {
            out.push_str(operator.operator.to_str());
            out.push(' ');
            write_type(&operator.type_annotation, out)
        }
        _ => false,
    };
    if !is_written {
        out.truncate(start);
    }
    is_written
}

/// The types that have a text. Says no if none of them has.
fn write_list<'t, 'a: 't>(
    nodes: impl IntoIterator<Item = &'t TSType<'a>>,
    separator: &str,
    out: &mut String,
) -> bool {
    let start = out.len();
    let mut end = start;
    for node in nodes {
        if end > start {
            out.push_str(separator);
        }
        if write_type(node, out) {
            end = out.len();
        } else {
            out.truncate(end);
        }
    }
    end > start
}

pub(crate) fn write_type_name(name: &TSTypeName<'_>, out: &mut String) -> bool {
    match name {
        TSTypeName::IdentifierReference(identifier) => {
            out.push_str(identifier.name.as_str());
            !identifier.name.is_empty()
        }
        TSTypeName::QualifiedName(qualified) => {
            write_type_name(&qualified.left, out) && {
                out.push('.');
                out.push_str(qualified.right.name.as_str());
                !qualified.right.name.is_empty()
            }
        }
        TSTypeName::ThisExpression(_) => false,
    }
}

fn write_queried(name: &TSTypeQueryExprName<'_>, out: &mut String) -> bool {
    name.as_ts_type_name().is_some_and(|name| write_type_name(name, out))
}
