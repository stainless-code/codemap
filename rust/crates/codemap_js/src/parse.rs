//! Parsing one file like the npm package does.

use oxc::allocator::{Allocator, Vec as ArenaVec};
use oxc::ast::ast::{
    AccessorProperty, ArrowFunctionExpression, CallExpression, CatchParameter, Class,
    FormalParameter, FormalParameterRest, Function, JSXOpeningElement, MethodDefinition,
    NewExpression, Program, PropertyDefinition, TaggedTemplateExpression, VariableDeclarator,
};
use oxc::ast_visit::{VisitMut, walk_mut};
use oxc::parser::{ParseOptions, Parser};
use oxc::span::SourceType;
use oxc::syntax::module_record::ModuleRecord;
use oxc::syntax::scope::ScopeFlags;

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

pub(crate) fn parse_as<'a>(arena: &'a Allocator, source: &'a str, lang: Lang) -> Parsed<'a> {
    let source_type =
        SourceType::unambiguous().with_typescript(lang.is_ts()).with_jsx(lang.has_jsx());
    let options = ParseOptions {
        preserve_parens: false,
        enable_ident_hashes: false,
        ..ParseOptions::default()
    };
    let parsed = Parser::new(arena, source, source_type).with_options(options).parse();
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

/// oxc also reads types in a JavaScript file, as an error. The npm package leaves
/// them out of the tree there.
struct ForgetTypes<'a> {
    arena: &'a Allocator,
}

impl<'a> VisitMut<'a> for ForgetTypes<'a> {
    fn visit_formal_parameter(&mut self, it: &mut FormalParameter<'a>) {
        it.decorators = ArenaVec::new_in(&self.arena);
        it.type_annotation = None;
        it.accessibility = None;
        it.optional = false;
        it.readonly = false;
        it.r#override = false;
        walk_mut::walk_formal_parameter(self, it);
    }

    fn visit_formal_parameter_rest(&mut self, it: &mut FormalParameterRest<'a>) {
        it.decorators = ArenaVec::new_in(&self.arena);
        it.type_annotation = None;
        walk_mut::walk_formal_parameter_rest(self, it);
    }

    fn visit_function(&mut self, it: &mut Function<'a>, flags: ScopeFlags) {
        it.type_parameters = None;
        it.this_param = None;
        it.return_type = None;
        walk_mut::walk_function(self, it, flags);
    }

    fn visit_arrow_function_expression(&mut self, it: &mut ArrowFunctionExpression<'a>) {
        it.type_parameters = None;
        it.return_type = None;
        walk_mut::walk_arrow_function_expression(self, it);
    }

    fn visit_class(&mut self, it: &mut Class<'a>) {
        it.type_parameters = None;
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
        it.type_annotation = None;
        walk_mut::walk_property_definition(self, it);
    }

    fn visit_accessor_property(&mut self, it: &mut AccessorProperty<'a>) {
        it.type_annotation = None;
        walk_mut::walk_accessor_property(self, it);
    }

    fn visit_variable_declarator(&mut self, it: &mut VariableDeclarator<'a>) {
        it.type_annotation = None;
        walk_mut::walk_variable_declarator(self, it);
    }

    fn visit_catch_parameter(&mut self, it: &mut CatchParameter<'a>) {
        it.type_annotation = None;
        walk_mut::walk_catch_parameter(self, it);
    }

    fn visit_call_expression(&mut self, it: &mut CallExpression<'a>) {
        it.type_arguments = None;
        walk_mut::walk_call_expression(self, it);
    }

    fn visit_new_expression(&mut self, it: &mut NewExpression<'a>) {
        it.type_arguments = None;
        walk_mut::walk_new_expression(self, it);
    }

    fn visit_tagged_template_expression(&mut self, it: &mut TaggedTemplateExpression<'a>) {
        it.type_arguments = None;
        walk_mut::walk_tagged_template_expression(self, it);
    }

    fn visit_jsx_opening_element(&mut self, it: &mut JSXOpeningElement<'a>) {
        it.type_arguments = None;
        walk_mut::walk_jsx_opening_element(self, it);
    }
}
