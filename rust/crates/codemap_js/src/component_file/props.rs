//! The properties of a component: rows of `type_members` with its name.
//! <https://vuejs.org/guide/components/props.html>

use oxc::ast::ast::{
    CallExpression, Declaration, ExportDefaultDeclarationKind, Expression, ObjectPropertyKind,
    Program, PropertyKey, Statement, TSType,
};
use oxc::span::{GetSpan, Span};

use crate::ast::{first_argument, identifier, type_identifier, unwrap_types};
use crate::context::Context;
use crate::rows::TypeMemberRow;

impl<'a> Context<'a> {
    pub(super) fn push_props(&mut self, program: &'a Program<'a>, component: &'a str) {
        for statement in &program.body {
            match statement {
                Statement::ExpressionStatement(it) => {
                    self.defined_in(program, &it.expression, component);
                }
                Statement::VariableDeclaration(it) => {
                    for init in it.declarations.iter().filter_map(|one| one.init.as_ref()) {
                        self.defined_in(program, init, component);
                    }
                }
                Statement::ExportDefaultDeclaration(it) => {
                    if let Some(options) = options(&it.declaration) {
                        self.written_in(options, component);
                    }
                }
                _ => {}
            }
        }
    }

    /// `defineProps<{ total: number }>()`, also in `withDefaults(…)`
    fn defined_in(
        &mut self,
        program: &'a Program<'a>,
        expression: &'a Expression<'a>,
        component: &'a str,
    ) {
        let Expression::CallExpression(call) = unwrap_types(expression) else { return };
        match identifier(&call.callee) {
            Some("withDefaults") => {
                if let Some(first) = first_argument(&call.arguments) {
                    self.defined_in(program, first, component);
                }
            }
            Some("defineProps") => self.of_call(program, call, component),
            _ => {}
        }
    }

    fn of_call(
        &mut self,
        program: &'a Program<'a>,
        call: &'a CallExpression<'a>,
        component: &'a str,
    ) {
        let given = call.type_arguments.as_ref().and_then(|given| given.params.first());
        match given {
            Some(TSType::TSTypeReference(named)) => {
                if let Some(name) = type_identifier(&named.type_name) {
                    self.of_named_type(program, name, component);
                }
            }
            Some(written) => self.push_members_of_type(written, component),
            None => {
                if let Some(props) = first_argument(&call.arguments) {
                    self.written_in(props, component);
                }
            }
        }
    }

    /// `defineProps<Props>()`. Who imports the type has its members there.
    fn of_named_type(&mut self, program: &'a Program<'a>, name: &str, component: &'a str) {
        for statement in &program.body {
            let declaration = match statement {
                Statement::ExportDeclaration(export) => Some(&export.declaration),
                statement => statement.as_declaration(),
            };
            match declaration {
                Some(Declaration::TSInterfaceDeclaration(it)) if it.id.name == name => {
                    self.push_type_members(&it.body.body, component);
                }
                Some(Declaration::TSTypeAliasDeclaration(it)) if it.id.name == name => {
                    self.push_members_of_type(&it.type_annotation, component);
                }
                _ => {}
            }
        }
    }

    /// `{ total: Number, open: { type: Boolean, required: true } }` or `["total"]`
    fn written_in(&mut self, props: &'a Expression<'a>, component: &'a str) {
        match unwrap_types(props) {
            Expression::ArrayExpression(names) => {
                for name in names.elements.iter().filter_map(|one| one.as_expression()) {
                    if let Expression::StringLiteral(text) = name {
                        let prop = self.string(text.value);
                        self.push_prop(component, prop, text.span, None, true);
                    }
                }
            }
            Expression::ObjectExpression(object) => {
                for property in &object.properties {
                    let ObjectPropertyKind::ObjectProperty(property) = property else { continue };
                    let Some(name) = self.key_name(&property.key, property.computed) else {
                        continue;
                    };
                    let value = unwrap_types(&property.value);
                    let written = value_of(value, "type");
                    let kind = match value {
                        Expression::ObjectExpression(_) => written,
                        _ => Some(value),
                    };
                    let kind = kind.map(|kind| self.written_type(kind.span()));
                    let is_required = matches!(value_of(value, "required"),
                        Some(Expression::BooleanLiteral(it)) if it.value);
                    self.push_prop(component, name, property.span, kind, !is_required);
                }
            }
            _ => {}
        }
    }

    fn push_prop(
        &mut self,
        component: &'a str,
        name: &'a str,
        span: Span,
        type_text: Option<&'a str>,
        is_optional: bool,
    ) {
        let row = TypeMemberRow {
            symbol_name: component,
            name,
            type_text,
            is_optional,
            is_readonly: false,
            doc_comment: self.doc_before(span.start),
            line_start: self.lines.line(span.start),
        };
        self.rows.type_members.push(row);
    }
}

/// `props` of `export default { props }` or `export default defineComponent({ props })`
fn options<'a>(declaration: &'a ExportDefaultDeclarationKind<'a>) -> Option<&'a Expression<'a>> {
    let mut written = unwrap_types(declaration.as_expression()?);
    if let Expression::CallExpression(call) = written {
        written = unwrap_types(first_argument(&call.arguments)?);
    }
    value_of(written, "props")
}

/// The value of a key in an object.
fn value_of<'a>(object: &'a Expression<'a>, name: &str) -> Option<&'a Expression<'a>> {
    let Expression::ObjectExpression(object) = object else { return None };
    object.properties.iter().find_map(|property| match property {
        ObjectPropertyKind::ObjectProperty(property) => match &property.key {
            PropertyKey::StaticIdentifier(key) if key.name == name => Some(&property.value),
            _ => None,
        },
        ObjectPropertyKind::SpreadProperty(_) => None,
    })
}
