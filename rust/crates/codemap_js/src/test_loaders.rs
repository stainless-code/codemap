//! `vi.mock()` and `vi.importActual()`, and their names in Jest.
//! <https://vitest.dev/api/vi.html>, <https://jestjs.io/docs/jest-object>

use oxc::ast::ast::{CallExpression, Expression, StringLiteral};
use oxc::span::GetSpan;

use crate::ast::{FunctionValue, Param, binding_name, plain_member};
use crate::context::Context;
use crate::value_types::is_plain;

const TEST_OBJECTS: [&str; 3] = ["vi", "vitest", "jest"];
const TEST_LOADERS: [&str; 4] = ["importActual", "importMock", "requireActual", "requireMock"];
const MOCKS: [&str; 2] = ["mock", "doMock"];

pub(crate) const RETURNED_TO_MOCK: &str = "vi.mock";

#[derive(Debug, Clone, Copy)]
pub(crate) struct Mock<'a> {
    pub path: &'a str,
    pub end: u32,
    /// The parameter that loads the original.
    loader_name: Option<&'a str>,
    /// Where it stands, until something calls it.
    pub unread_loader: Option<u32>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct TestLoad<'a> {
    pub path: &'a str,
    pub start: u32,
    pub is_promise: bool,
    /// The mock that this call stands in, by its index.
    pub own_mock: Option<usize>,
}

/// The arguments of a call to one of `names` of a test object.
fn arguments_of<'a>(
    call: &'a CallExpression<'a>,
    names: &[&str],
    objects: &[&str],
) -> impl Iterator<Item = &'a Expression<'a>> {
    let is_one = call
        .callee
        .as_member_expression()
        .and_then(plain_member)
        .is_some_and(|(object, name)| objects.contains(&object) && names.contains(&name));
    let arguments = if is_one { &call.arguments[..] } else { &[] };
    arguments.iter().filter_map(|argument| argument.as_expression())
}

fn as_path<'a>(node: &'a Expression<'a>) -> Option<&'a StringLiteral<'a>> {
    match node {
        Expression::StringLiteral(literal) => Some(literal),
        _ => None,
    }
}

impl<'a> Context<'a> {
    pub(crate) fn own_mock(&self, path: &str, start: u32) -> Option<usize> {
        self.mocks.iter().position(|mock| mock.path == path && start < mock.end)
    }

    pub(crate) fn test_load_of(
        &self,
        call: &'a CallExpression<'a>,
        knows_mocks: bool,
    ) -> Option<TestLoad<'a>> {
        if let Expression::Identifier(callee) = &call.callee {
            let start = call.span.start;
            let own_mock = self.mocks.iter().rposition(|mock| {
                mock.loader_name == Some(callee.name.as_str()) && start < mock.end
            });
            let own_mock = own_mock.filter(|_| knows_mocks)?;
            let path = self.mocks[own_mock].path;
            return Some(TestLoad { path, start, is_promise: true, own_mock: Some(own_mock) });
        }
        let literal = as_path(arguments_of(call, &TEST_LOADERS, &TEST_OBJECTS).next()?)?;
        let path = self.string(literal.value);
        let start = literal.span.start;
        let (_, name) = plain_member(call.callee.as_member_expression()?)?;
        Some(TestLoad {
            path,
            start,
            is_promise: name.starts_with("import"),
            own_mock: self.own_mock(path, start).filter(|_| knows_mocks),
        })
    }

    /// The load in a call, or in `await` of one.
    pub(crate) fn test_load_in(&self, value: &'a Expression<'a>) -> Option<TestLoad<'a>> {
        let call = match value {
            Expression::AwaitExpression(awaited) => &awaited.argument,
            _ => value,
        };
        match call {
            Expression::CallExpression(call) => self.test_load_of(call, true),
            _ => None,
        }
    }

    pub(crate) fn mock_of(&self, call: &'a CallExpression<'a>) -> Option<Mock<'a>> {
        let module = arguments_of(call, &MOCKS, &TEST_OBJECTS).next()?;
        let path = match module {
            Expression::ImportExpression(import) => &import.source,
            _ => module,
        };
        let mock = Mock {
            path: self.string(as_path(path)?.value),
            end: call.span.end,
            loader_name: None,
            unread_loader: None,
        };
        let factory = arguments_of(call, &MOCKS, &["vi", "vitest"]).nth(1);
        let Some(factory) = factory.filter(|node| !matches!(node, Expression::ObjectExpression(_)))
        else {
            return Some(mock);
        };
        let Some(function) = FunctionValue::of(factory) else {
            return Some(Mock { unread_loader: Some(factory.span().start), ..mock });
        };
        Some(match function.params().first() {
            Some(Param::Named(loader)) if is_plain(loader) => Mock {
                loader_name: binding_name(&loader.pattern),
                unread_loader: Some(loader.span.start),
                ..mock
            },
            Some(Param::This(this)) => {
                Mock { loader_name: Some("this"), unread_loader: Some(this.span.start), ..mock }
            }
            _ => mock,
        })
    }
}
