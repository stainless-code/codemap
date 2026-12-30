//! `describe`, `it` and `test`, with what is skipped.

use std::sync::LazyLock;

use codemap_text::{count, js};
use oxc::ast::ast::{CallExpression, Expression};
use oxc::span::{GetSpan, Span};
use regex::Regex;

use crate::ast::{FunctionValue, first_argument};
use crate::context::Context;
use crate::rows::{Framework, TestKind, TestSuiteRow};

pub(crate) struct Tests {
    framework: Framework,
    is_test_file: bool,
    open: Vec<(Span, u32)>,
}

/// `test.skip.each(…)`
#[derive(Clone, Copy)]
struct TestCallee<'a> {
    kind: TestKind,
    flags: Flags,
    last: Option<&'a str>,
}

#[derive(Clone, Copy, Default)]
#[expect(clippy::struct_excessive_bools, reason = "a test can be all of it at once")]
struct Flags {
    skip: bool,
    only: bool,
    todo: bool,
    conditional: bool,
}

impl Flags {
    const fn is_empty(self) -> bool {
        !(self.skip || self.only || self.todo || self.conditional)
    }

    /// `None` for a name that is no modifier.
    fn with(mut self, modifier: &str) -> Option<Self> {
        match modifier {
            "skip" | "fixme" => self.skip = true,
            "only" => self.only = true,
            "todo" => self.todo = true,
            "skipIf" | "runIf" => self.conditional = true,
            "each" | "for" | "concurrent" | "sequential" | "serial" | "parallel" | "shuffle" => {}
            _ => return None,
        }
        Some(self)
    }
}

const RETURN_THE_TEST_FUNCTION: [&str; 4] = ["each", "for", "skipIf", "runIf"];

static TEST_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:^|/)(?:__tests__|tests?|specs?|e2e)/|(?:^|[/._-])(?:test|spec|e2e|cy)\.[cm]?[jt]sx?\z",
    )
    .expect("a valid pattern")
});

impl Tests {
    pub(crate) fn of(cx: &Context<'_>) -> Self {
        let imports =
            |names: &[&str]| cx.rows.imports.iter().any(|import| names.contains(&import.source));
        let framework = if imports(&["vitest"]) {
            Framework::Vitest
        } else if imports(&["@jest/globals", "jest"]) {
            Framework::Jest
        } else if imports(&["bun:test"]) {
            Framework::BunTest
        } else if imports(&["node:test", "test"]) {
            Framework::NodeTest
        } else if imports(&["mocha"]) {
            Framework::Mocha
        } else {
            Framework::Unknown
        };
        let is_test_file = framework != Framework::Unknown
            || imports(&["@playwright/test"])
            || TEST_PATH.is_match(cx.path);
        Self { framework, is_test_file, open: Vec::new() }
    }

    pub(crate) fn enter_call<'a>(&mut self, cx: &mut Context<'a>, call: &'a CallExpression<'a>) {
        let Some(test) = test_callee(&call.callee) else { return };
        if test.last.is_some_and(|last| RETURN_THE_TEST_FUNCTION.contains(&last)) {
            return;
        }
        let Some(name) = self.title(cx, call, &test) else { return };
        let index = count(cx.rows.test_suites.len());
        let (line_start, line_end) = cx.line_range(call.span);
        cx.rows.test_suites.push(TestSuiteRow {
            name,
            kind: test.kind,
            line_start,
            line_end,
            parent_index: self.open.last().map(|(_, index)| *index),
            is_skipped: test.flags.skip,
            is_only: test.flags.only,
            is_todo: test.flags.todo,
            is_conditional: test.flags.conditional,
            framework: self.framework,
        });
        if matches!(test.kind, TestKind::Describe | TestKind::Suite | TestKind::Context) {
            self.open.push((call.span, index));
        }
    }

    pub(crate) fn exit_call(&mut self, call: &CallExpression<'_>) {
        if self.open.last().is_some_and(|(span, _)| *span == call.span) {
            self.open.pop();
        }
    }

    fn title<'a>(
        &self,
        cx: &Context<'a>,
        call: &'a CallExpression<'a>,
        test: &TestCallee<'a>,
    ) -> Option<&'a str> {
        let title = first_argument(&call.arguments)?;
        match title {
            Expression::StringLiteral(title) => return Some(cx.string(title.value)),
            Expression::TemplateLiteral(title) => {
                let mut text = String::new();
                for (at, part) in title.quasis.iter().enumerate() {
                    text.push_str(part.value.cooked.map_or("", |cooked| cx.string(cooked)));
                    if at < title.expressions.len() {
                        text.push_str("${…}");
                    }
                }
                return Some(cx.keep(&text));
            }
            _ if !self.is_test_file => return None,
            _ => {}
        }
        let rest = &call.arguments[1..];
        let is_function =
            |node: Option<&'a Expression<'a>>| node.and_then(FunctionValue::of).is_some();
        if !rest.iter().any(|argument| is_function(argument.as_expression())) {
            // `test.skip(browserName === 'webkit', 'not ready')` skips the test around it.
            let is_text = |reason: &Expression| {
                matches!(reason, Expression::StringLiteral(_) | Expression::TemplateLiteral(_))
            };
            let has_only_reason =
                rest.first().is_none_or(|reason| reason.as_expression().is_some_and(is_text));
            let is_annotation = test.kind == TestKind::Test && test.flags.skip && has_only_reason;
            if test.flags.is_empty() || is_function(Some(title)) || is_annotation {
                return None;
            }
        }
        Some(on_one_line(cx, cx.text(title.span())))
    }
}

/// Each run of spaces becomes one.
fn on_one_line<'a>(cx: &Context<'a>, text: &'a str) -> &'a str {
    let mut line = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(js::is_space) {
        line.push_str(&rest[..at]);
        line.push(' ');
        rest = &rest[at..];
        rest = &rest[js::spaces(rest)..];
    }
    if line.is_empty() {
        return text;
    }
    line.push_str(rest);
    cx.keep(&line)
}

fn test_callee<'a>(callee: &'a Expression<'a>) -> Option<TestCallee<'a>> {
    match callee {
        Expression::Identifier(name) => {
            let (kind, skip) = match name.name.as_str() {
                "describe" => (TestKind::Describe, false),
                "it" => (TestKind::It, false),
                "test" => (TestKind::Test, false),
                "suite" => (TestKind::Suite, false),
                "context" => (TestKind::Context, false),
                "xit" => (TestKind::It, true),
                "xtest" => (TestKind::Test, true),
                "xdescribe" => (TestKind::Describe, true),
                _ => return None,
            };
            Some(TestCallee { kind, flags: Flags { skip, ..Flags::default() }, last: None })
        }
        // The names come first: a chain of calls can have thousands of links, and
        // each of them asks.
        Expression::CallExpression(call) => {
            let Expression::StaticMemberExpression(member) = &call.callee else { return None };
            if !RETURN_THE_TEST_FUNCTION.contains(&member.property.name.as_str()) {
                return None;
            }
            Some(TestCallee { last: None, ..test_callee(&call.callee)? })
        }
        Expression::StaticMemberExpression(member) => {
            let name = member.property.name.as_str();
            if name != "describe" {
                Flags::default().with(name)?;
            }
            let base = test_callee(&member.object)?;
            if name == "describe" {
                let is_playwright = base.kind == TestKind::Test && base.last.is_none();
                return is_playwright.then_some(TestCallee {
                    kind: TestKind::Describe,
                    last: Some(name),
                    ..base
                });
            }
            Some(TestCallee { flags: base.flags.with(name)?, last: Some(name), ..base })
        }
        _ => None,
    }
}
