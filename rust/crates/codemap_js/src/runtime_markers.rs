//! `console`, `debugger`, `throw` and `process.env`.

use codemap_text::js;
use oxc::ast::ast::{
    CallExpression, DebuggerStatement, Expression, MemberExpression, ThrowStatement,
    VariableDeclarator,
};
use oxc::span::{GetSpan, Span};

use crate::ast::plain_member;
use crate::context::{Context, columns};
use crate::rows::{RuntimeMarkerKind, RuntimeMarkerRow};

const LONGEST_THROWN_TEXT: u32 = 200;

fn is_process_env(node: &Expression<'_>) -> bool {
    node.as_member_expression().and_then(plain_member) == Some(("process", "env"))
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

    pub(crate) fn mark_env_variable(&mut self, variable: &'a VariableDeclarator<'a>) {
        if let Some(init) = variable.init.as_ref().filter(|init| is_process_env(init)) {
            self.mark(RuntimeMarkerKind::ProcessEnv, init.span(), None);
        }
    }

    pub(crate) fn mark_env_member(&mut self, member: &'a MemberExpression<'a>) {
        if !is_process_env(member.object()) {
            return;
        }
        match member {
            MemberExpression::StaticMemberExpression(member) => self.mark(
                RuntimeMarkerKind::ProcessEnv,
                Span::new(member.object.span().start, member.property.span.end),
                Some(member.property.name.as_str()),
            ),
            MemberExpression::ComputedMemberExpression(member) => {
                if let Expression::StringLiteral(name) = &member.expression {
                    let name = self.string(name.value);
                    self.mark(RuntimeMarkerKind::ProcessEnv, member.span, Some(name));
                }
            }
            MemberExpression::PrivateFieldExpression(_) => {}
        }
    }
}
