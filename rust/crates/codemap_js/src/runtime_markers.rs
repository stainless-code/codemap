//! `console`, `debugger`, `throw`, and what reads an environment variable.

use codemap_text::js;
use oxc::ast::ast::{
    Argument, BindingPattern, CallExpression, DebuggerStatement, Expression, MemberExpression,
    ThrowStatement, VariableDeclarator,
};
use oxc::span::{GetSpan, Span};

use crate::ast::{identifier, plain_member};
use crate::context::{Context, columns};
use crate::rows::{RuntimeMarkerKind, RuntimeMarkerRow};

const LONGEST_THROWN_TEXT: u32 = 200;

/// An object that has the variables, such as `process.env`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Environment {
    /// Node, and Bun with a name of its own for the same.
    Process,
    /// What Vite writes into the code when it builds.
    ImportMeta,
    /// Has them behind `get`.
    Deno,
}

impl Environment {
    fn of(node: &Expression<'_>) -> Option<Self> {
        let node = node.get_inner_expression();
        let Some(MemberExpression::StaticMemberExpression(member)) = node.as_member_expression()
        else {
            return None;
        };
        if member.property.name != "env" {
            return None;
        }
        match member.object.get_inner_expression() {
            Expression::Identifier(object) => match object.name.as_str() {
                "process" | "Bun" => Some(Self::Process),
                "Deno" => Some(Self::Deno),
                _ => None,
            },
            Expression::StaticMemberExpression(object) if object.property.name == "process" => {
                identifier(&object.object)
                    .is_some_and(|name| name == "globalThis")
                    .then_some(Self::Process)
            }
            Expression::ImportMeta(_) => Some(Self::ImportMeta),
            _ => None,
        }
    }

    fn kind(self) -> RuntimeMarkerKind {
        match self {
            Self::Process | Self::Deno => RuntimeMarkerKind::ProcessEnv,
            Self::ImportMeta => RuntimeMarkerKind::ImportMetaEnv,
        }
    }
}

impl<'a> Context<'a> {
    fn mark(&mut self, kind: RuntimeMarkerKind, span: Span, detail: Option<&'a str>) {
        let (start, column_end) = columns(&self.lines, span);
        self.rows.runtime_markers.push(RuntimeMarkerRow {
            kind,
            line_start: start.line,
            column_start: start.column,
            column_end,
            detail,
            scope_local_id: self.scopes.declaration_id(),
        });
    }

    pub(crate) fn mark_console(&mut self, call: &'a CallExpression<'a>) {
        let callee = call.callee.as_member_expression().and_then(plain_member);
        if let Some(("console", method)) = callee {
            self.mark(RuntimeMarkerKind::Console, call.callee.span(), Some(method));
        }
    }

    pub(crate) fn mark_debugger(&mut self, node: &DebuggerStatement) {
        self.mark(RuntimeMarkerKind::Debugger, node.span, None);
    }

    pub(crate) fn mark_throw(&mut self, node: &ThrowStatement<'a>) {
        let text = self.text(node.argument.span());
        let detail = if text.len() > LONGEST_THROWN_TEXT as usize
            && js::utf16_len(text) > LONGEST_THROWN_TEXT
        {
            self.keep(&format!("{}...", js::first_units(text, LONGEST_THROWN_TEXT - 3)))
        } else {
            text
        };
        self.mark(RuntimeMarkerKind::Throw, node.span, Some(detail));
    }

    /// `const { PORT } = process.env`. Without a name, something else takes the
    /// whole object: `const env = process.env`.
    pub(crate) fn mark_env_variable(&mut self, variable: &'a VariableDeclarator<'a>) {
        let Some(init) = &variable.init else { return };
        let Some(environment) = Environment::of(init) else { return };
        let mut takes_all = true;
        if let BindingPattern::ObjectPattern(pattern) = &variable.id
            && environment != Environment::Deno
        {
            takes_all = pattern.rest.is_some();
            for property in &pattern.properties {
                match self.key_name(&property.key, property.computed) {
                    Some(name) => self.mark(environment.kind(), property.key.span(), Some(name)),
                    None => takes_all = true,
                }
            }
        }
        if takes_all {
            self.mark(environment.kind(), init.span(), None);
        }
    }

    pub(crate) fn mark_env_member(&mut self, member: &'a MemberExpression<'a>) {
        let environment = Environment::of(member.object());
        let Some(environment) = environment.filter(|one| *one != Environment::Deno) else {
            return;
        };
        match member {
            MemberExpression::StaticMemberExpression(member) => self.mark(
                environment.kind(),
                Span::new(member.object.span().start, member.property.span.end),
                Some(member.property.name.as_str()),
            ),
            MemberExpression::ComputedMemberExpression(member) => {
                if let Expression::StringLiteral(name) = &member.expression {
                    let name = self.string(name.value);
                    self.mark(environment.kind(), member.span, Some(name));
                }
            }
            MemberExpression::PrivateFieldExpression(_) => {}
        }
    }

    /// `Deno.env.get("PORT")`
    pub(crate) fn mark_env_call(&mut self, call: &'a CallExpression<'a>) {
        let Some(MemberExpression::StaticMemberExpression(callee)) =
            call.callee.as_member_expression()
        else {
            return;
        };
        if matches!(callee.property.name.as_str(), "get" | "has")
            && Environment::of(&callee.object) == Some(Environment::Deno)
            && let Some(Argument::StringLiteral(name)) = call.arguments.first()
        {
            let name = self.string(name.value);
            self.mark(RuntimeMarkerKind::ProcessEnv, call.span, Some(name));
        }
    }
}
