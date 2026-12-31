//! Parsing one file like the npm package does.

use oxc::allocator::{Allocator, Vec as ArenaVec};
use oxc::ast::ast::{
    Class, FormalParameter, FormalParameterRest, MethodDefinition, Program, PropertyDefinition,
};
use oxc::ast_visit::{VisitMut, walk_mut};
use oxc::parser::{ParseOptions, Parser};
use oxc::span::SourceType;
use oxc::syntax::module_record::ModuleRecord;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lang {
    Js,
    Jsx,
    Ts,
    Tsx,
}

pub(crate) struct Parsed<'a> {
    pub program: &'a Program<'a>,
    pub module_record: ModuleRecord<'a>,
    pub errors: Vec<ParseError>,
    pub lang: Lang,
}

#[derive(Debug)]
pub(crate) struct ParseError {
    pub message: String,
    pub start: Option<u32>,
}

impl Lang {
    pub(crate) fn of(path: &str) -> Self {
        let name = path.rsplit('/').next().unwrap_or(path);
        // Like `extname()`: a name that starts with its only dot has no ending.
        let ending = name.rfind('.').filter(|&at| at > 0).map(|at| name[at..].to_ascii_lowercase());
        match ending.as_deref() {
            Some(".tsx") => Self::Tsx,
            Some(".jsx") => Self::Jsx,
            Some(".ts" | ".mts" | ".cts") => Self::Ts,
            _ => Self::Js,
        }
    }

    pub(crate) const fn is_ts(self) -> bool {
        matches!(self, Self::Ts | Self::Tsx)
    }

    pub(crate) const fn has_jsx(self) -> bool {
        matches!(self, Self::Jsx | Self::Tsx)
    }
}

impl<'a> Parsed<'a> {
    /// Nothing but the error.
    pub(crate) fn too_deep(arena: &'a Allocator, lang: Lang) -> Self {
        let error = ParseError { message: "nested too deeply to parse".to_owned(), start: None };
        Self { errors: vec![error], ..parse_as(arena, "", lang) }
    }
}

/// A `.js` file with errors may have JSX in it.
pub(crate) fn parse<'a>(arena: &'a Allocator, source: &'a str, lang: Lang) -> Parsed<'a> {
    let parsed = parse_as(arena, source, lang);
    if lang != Lang::Js || parsed.errors.is_empty() {
        return parsed;
    }
    let with_jsx = parse_as(arena, source, Lang::Jsx);
    let first_error = |parsed: &Parsed<'_>| parsed.errors.first().and_then(|error| error.start);
    let (js_at, jsx_at) = (first_error(&parsed), first_error(&with_jsx));
    let is_better = with_jsx.errors.is_empty()
        || jsx_at > js_at
        || (jsx_at == js_at && with_jsx.errors.len() < parsed.errors.len());
    if is_better { with_jsx } else { parsed }
}

pub(crate) fn parse_options() -> ParseOptions {
    ParseOptions { preserve_parens: false, enable_ident_hashes: false, ..ParseOptions::default() }
}

pub(crate) fn parse_as<'a>(arena: &'a Allocator, source: &'a str, lang: Lang) -> Parsed<'a> {
    let source_type =
        SourceType::unambiguous().with_typescript(lang.is_ts()).with_jsx(lang.has_jsx());
    let parsed = Parser::new(arena, source, source_type).with_options(parse_options()).parse();
    let errors: Vec<_> = parsed
        .diagnostics
        .into_vec()
        .into_iter()
        .map(|error| ParseError {
            message: error.message.to_string(),
            start: error.labels.first().map(oxc::diagnostics::LabeledSpan::offset),
        })
        .collect();
    let program = arena.alloc(parsed.program);
    if !lang.is_ts() && !errors.is_empty() {
        ForgetTypes { arena }.visit_program(program);
    }
    Parsed { program, module_record: parsed.module_record, errors, lang }
}

/// In a JavaScript file with errors oxc keeps what only TypeScript has. The npm
/// package leaves it out of the tree there. Types themselves can't be in it, they
/// are a fatal error.
struct ForgetTypes<'a> {
    arena: &'a Allocator,
}

impl<'a> VisitMut<'a> for ForgetTypes<'a> {
    fn visit_formal_parameter(&mut self, it: &mut FormalParameter<'a>) {
        it.decorators = ArenaVec::new_in(&self.arena);
        it.accessibility = None;
        it.readonly = false;
        it.r#override = false;
        walk_mut::walk_formal_parameter(self, it);
    }

    fn visit_formal_parameter_rest(&mut self, it: &mut FormalParameterRest<'a>) {
        it.decorators = ArenaVec::new_in(&self.arena);
        walk_mut::walk_formal_parameter_rest(self, it);
    }

    fn visit_class(&mut self, it: &mut Class<'a>) {
        it.implements = ArenaVec::new_in(&self.arena);
        if let Some(heritage) = &mut it.heritage {
            heritage.type_arguments = None;
        }
        walk_mut::walk_class(self, it);
    }

    fn visit_method_definition(&mut self, it: &mut MethodDefinition<'a>) {
        it.accessibility = None;
        walk_mut::walk_method_definition(self, it);
    }

    fn visit_property_definition(&mut self, it: &mut PropertyDefinition<'a>) {
        it.accessibility = None;
        it.readonly = false;
        walk_mut::walk_property_definition(self, it);
    }
}
