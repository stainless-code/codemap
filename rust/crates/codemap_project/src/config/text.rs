//! Reads the settings of a `config.ts` or `config.js` from its text, without
//! running it. Only plain values can be read like that.

use std::path::Path;

use oxc::allocator::Allocator;
use oxc::ast::ast::{
    Argument, ArrayExpressionElement, AssignmentTarget, ExportDefaultDeclarationKind, Expression,
    Program, PropertyKey, PropertyKind, Statement, UnaryOperator,
};
use oxc::parser::Parser;
use oxc::span::SourceType;
use oxc::syntax::operator::AssignmentOperator;
use serde_json::{Map, Number, Value};

use crate::Refusal;

/// The parser needs stack for each level.
const MAX_BRACKETS: usize = 500;
const MAX_LENGTH: usize = 30_000;

pub(crate) fn read(file: &Path, source: &str) -> Result<Value, Refusal> {
    if let Some(value) = plain_values(file, source) {
        return Ok(value);
    }
    Err(Refusal(format!(
        "Codemap config {} would have to be run, which this version can't do yet. Write plain values into it, or use a config.json.",
        file.display()
    )))
}

fn plain_values(file: &Path, source: &str) -> Option<Value> {
    let brackets = source.matches(['[', '(', '{', '<']).count() + source.matches("=>").count();
    // `- - - 1` needs stack too, but no brackets.
    let signs = source.matches('-').count();
    if brackets.max(signs) > MAX_BRACKETS || source.len() > MAX_LENGTH {
        return None;
    }
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(file).ok()?;
    let parsed = Parser::new(&allocator, source, source_type).parse();
    if !parsed.diagnostics.is_empty() {
        return None;
    }
    value_of(exported(&parsed.program)?)
}

/// What the only statement exports. An import of codemap itself doesn't count.
fn exported<'a>(program: &'a Program<'a>) -> Option<&'a Expression<'a>> {
    let mut statements = program.body.iter().filter(|statement| {
        !matches!(statement, Statement::ImportDeclaration(import)
            if import.source.value == "@stainless-code/codemap")
    });
    let (statement, None) = (statements.next()?, statements.next()) else { return None };
    match statement {
        Statement::ExportDefaultDeclaration(export) => match &export.declaration {
            ExportDefaultDeclarationKind::FunctionDeclaration(_)
            | ExportDefaultDeclarationKind::ClassDeclaration(_)
            | ExportDefaultDeclarationKind::TSInterfaceDeclaration(_) => None,
            declaration => declaration.as_expression(),
        },
        Statement::ExpressionStatement(statement) => {
            let Expression::AssignmentExpression(assignment) = &statement.expression else {
                return None;
            };
            let AssignmentTarget::StaticMemberExpression(target) = &assignment.left else {
                return None;
            };
            let is_export = assignment.operator == AssignmentOperator::Assign
                && target.property.name == "exports"
                && matches!(&target.object, Expression::Identifier(object) if object.name == "module");
            is_export.then_some(&assignment.right)
        }
        _ => None,
    }
}

fn value_of(expression: &Expression) -> Option<Value> {
    match expression {
        Expression::NullLiteral(_) => Some(Value::Null),
        Expression::BooleanLiteral(literal) => Some(literal.value.into()),
        Expression::StringLiteral(literal) => Some(literal.value.as_str()?.into()),
        Expression::NumericLiteral(literal) => number(literal.value),
        Expression::UnaryExpression(unary) if unary.operator == UnaryOperator::UnaryNegation => {
            number(-value_of(&unary.argument)?.as_f64()?)
        }
        Expression::TemplateLiteral(template) => match template.quasis.as_slice() {
            [text] => Some(text.value.cooked?.as_str().into()),
            _ => None,
        },
        Expression::ArrayExpression(array) => array
            .elements
            .iter()
            .map(ArrayExpressionElement::as_expression)
            .map(|item| value_of(item?))
            .collect(),
        Expression::ObjectExpression(object) => {
            let mut fields = Map::new();
            for property in &object.properties {
                let property = property.as_property()?;
                if property.computed || property.kind != PropertyKind::Init || property.method {
                    return None;
                }
                let name = match &property.key {
                    PropertyKey::StaticIdentifier(name) => name.name.to_string(),
                    PropertyKey::StringLiteral(name) => name.value.as_str()?.to_owned(),
                    PropertyKey::NumericLiteral(name) => codemap_text::js::number(name.value),
                    _ => return None,
                };
                fields.insert(name, value_of(&property.value)?);
            }
            Some(Value::Object(fields))
        }
        Expression::CallExpression(call) => {
            let is_define =
                matches!(&call.callee, Expression::Identifier(name) if name.name == "defineConfig");
            let first = call.arguments.first().and_then(Argument::as_expression)?;
            if is_define { value_of(first) } else { None }
        }
        Expression::TSSatisfiesExpression(typed) => value_of(&typed.expression),
        _ => None,
    }
}

/// Whole numbers stay whole, as `JSON.parse` would give them.
fn number(value: f64) -> Option<Value> {
    serde_json::from_str::<Number>(&codemap_text::js::number(value)).ok().map(Value::Number)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(source: &str) -> Option<Value> {
        plain_values(Path::new("config.ts"), source)
    }

    #[test]
    fn reads_plain_values() {
        let source = r#"import { defineConfig, type CodemapUserConfig } from "@stainless-code/codemap";
export default defineConfig({
  gates: [{ name: 'a', "recipe": `x`, params: { row_limit: -1, all: true }, level: "note" }],
  autoIndex: false,
} satisfies CodemapUserConfig);
"#;
        assert_eq!(
            read(source),
            Some(serde_json::json!({
                "gates": [{
                    "name": "a",
                    "recipe": "x",
                    "params": { "row_limit": -1, "all": true },
                    "level": "note",
                }],
                "autoIndex": false,
            }))
        );
        assert_eq!(
            read("module.exports = { autoIndex: false };"),
            Some(serde_json::json!({ "autoIndex": false }))
        );
    }

    #[test]
    fn does_not_guess_what_code_means() {
        let deep = format!("export default {{ gates: {}1 }};", "- ".repeat(14_000));
        for source in [
            "import { gates } from './g';\nexport default { gates };",
            "import { defineConfig } from './g';\nexport default defineConfig({});",
            "export default { gates: make() };",
            "export default () => ({ gates: [] });",
            "export default { gates: [], ...a };",
            "export default { include: [`a${n}`] };",
            "export default { get gates() { return []; } };",
            "export default {};\nchange();",
            "export default { gates: [ };",
            "module.exports = { gates: make() };",
            "module.exports ||= {};",
            "module[exports] = {};",
            "other.exports = {};",
            "module.exports.gates = [];",
            "module.exports = {};\nexport default {};",
            "",
            &deep,
        ] {
            assert_eq!(read(source), None, "{source}");
        }
    }
}
