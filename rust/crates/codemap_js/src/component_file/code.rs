//! Reads the JavaScript in a template, one piece at a time.

use oxc::allocator::Allocator;
use oxc::ast::ast::{ArrowFunctionExpression, Expression};
use oxc::ast_visit::VisitMut;
use oxc::diagnostics::LabeledSpan;
use oxc::parser::Parser;
use oxc::span::{SourceType, Span};

use super::trimmed;
use crate::parse::{ParseError, parse_options};

pub(super) struct Pieces<'a> {
    pub arena: &'a Allocator,
    pub source: &'a str,
    /// What nobody can read, so uses may be missing.
    pub errors: Vec<ParseError>,
}

/// Moves a piece that was read by itself to its place in the file.
struct Move(u32);

impl VisitMut<'_> for Move {
    fn visit_span(&mut self, it: &mut Span) {
        *it = Span::new(it.start.wrapping_add(self.0), it.end.wrapping_add(self.0));
    }
}

impl<'a> Pieces<'a> {
    pub(super) fn text(&self, span: Span) -> &'a str {
        span.source_text(self.source)
    }

    pub(super) fn expression(&mut self, span: Span) -> Option<&'a Expression<'a>> {
        self.note(|pieces| pieces.read("", span, ""))
    }

    /// `(item, index)` in `v-for="(item, index) in items"`, as the parameters of
    /// a function.
    pub(super) fn parameters(&mut self, span: Span) -> Option<&'a ArrowFunctionExpression<'a>> {
        self.note(|pieces| pieces.function("(", span, ")=>0"))
    }

    /// `T extends Item`, as those of a function.
    pub(super) fn type_parameters(
        &mut self,
        span: Span,
    ) -> Option<&'a ArrowFunctionExpression<'a>> {
        self.note(|pieces| pieces.function("<", span, ">()=>0"))
    }

    /// `save`, `() => save(1)` or `save(1); close()`
    pub(super) fn handler(&mut self, span: Span) -> Option<&'a Expression<'a>> {
        let whole = self.read("", span, "").ok();
        let is_function = |handler: &&Expression| {
            handler.is_function()
                || handler.is_identifier_reference()
                || handler.is_member_expression()
        };
        if let Some(handler) = whole.filter(is_function) {
            return Some(handler);
        }
        self.note(|pieces| {
            let mut handler = pieces.moved("()=>{", span, "}")?;
            if let Expression::ArrowFunctionExpression(function) = &mut handler {
                function.span = span;
            }
            Ok(&*pieces.arena.alloc(handler))
        })
    }

    /// `color: v-bind(color)` or `v-bind('theme.color')` in a style.
    /// <https://vuejs.org/api/sfc-css-features.html#v-bind-in-css>
    pub(super) fn bound_in(&mut self, style: Span) -> Vec<&'a Expression<'a>> {
        const BIND: &str = "v-bind(";
        let text = self.text(style);
        let mut found = Vec::new();
        for (at, _) in text.match_indices(BIND) {
            let start = at + BIND.len();
            let mut open = 0_u32;
            let end = text[start..].find(|c| {
                open += u32::from(c == '(');
                let is_end = c == ')' && open == 0;
                open = open.saturating_sub(u32::from(c == ')'));
                is_end
            });
            let Some(end) = end.map(|end| start + end) else { break };
            let place = |at: usize| style.start + codemap_text::count(at);
            let mut span = trimmed(self.source, Span::new(place(start), place(end)));
            if span.is_empty() {
                continue;
            }
            let is_quoted = |quote| {
                let code = self.text(span);
                code.len() > 1 && code.starts_with(quote) && code.ends_with(quote)
            };
            if is_quoted('"') || is_quoted('\'') {
                span = Span::new(span.start + 1, span.end - 1);
            }
            found.extend(self.expression(span));
        }
        found
    }

    fn note<T>(&mut self, read: impl FnOnce(&Self) -> Result<T, ParseError>) -> Option<T> {
        read(self).map_err(|error| self.errors.push(error)).ok()
    }

    fn function(
        &self,
        before: &str,
        span: Span,
        after: &str,
    ) -> Result<&'a ArrowFunctionExpression<'a>, ParseError> {
        let mut read = self.moved(before, span, after)?;
        let Expression::ArrowFunctionExpression(function) = &mut read else {
            return Err(ParseError { message: "no names".to_owned(), start: Some(span.start) });
        };
        function.span = span;
        let Expression::ArrowFunctionExpression(function) = self.arena.alloc(read) else {
            unreachable!("it is one two lines above")
        };
        Ok(function)
    }

    fn read(
        &self,
        before: &str,
        span: Span,
        after: &str,
    ) -> Result<&'a Expression<'a>, ParseError> {
        self.moved(before, span, after).map(|read| &*self.arena.alloc(read))
    }

    fn moved(&self, before: &str, span: Span, after: &str) -> Result<Expression<'a>, ParseError> {
        let span = trimmed(self.source, span);
        let text = self.text(span);
        let code = if before.is_empty() && after.is_empty() {
            text
        } else {
            self.arena.alloc_concat_strs_array([before, text, after])
        };
        let by = span.start.wrapping_sub(codemap_text::count(before.len()));
        let mut read = Parser::new(self.arena, code, SourceType::ts())
            .with_options(parse_options())
            .parse_expression()
            .map_err(|errors| {
                let first = errors.into_iter().next();
                let start = first.as_ref().and_then(|error| error.labels.first());
                let start = start.map_or(0, LabeledSpan::offset).wrapping_add(by);
                ParseError {
                    message: first.map_or_else(String::new, |error| error.message.to_string()),
                    start: Some(start.clamp(span.start, span.end)),
                }
            })?;
        Move(by).visit_expression(&mut read);
        Ok(read)
    }
}
