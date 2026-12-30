//! Where the comments and the bodies in a file are, to compare its code with an
//! older version. All places are in bytes.

use std::ops::Range;

use oxc::allocator::Allocator;
use oxc::ast::ast::{
    ArrowFunctionExpression, Class, ClassBody, ClassType, Function, MethodDefinition,
    MethodDefinitionKind, Program,
};
use oxc::ast_visit::{Visit, walk};
use oxc::parser::{ParseOptions, Parser};
use oxc::span::{GetSpan, SourceType, Span};
use oxc::syntax::scope::ScopeFlags;

use crate::depth::with_stack;
use crate::parse::Lang;

/// In the order of the file, a body before those inside it.
#[derive(Debug, Default)]
pub struct Outline {
    pub comments: Vec<Range<usize>>,
    pub function_bodies: Vec<Range<usize>>,
    pub class_bodies: Vec<Range<usize>>,
    /// Of declared classes, without those in expressions.
    pub class_names: Vec<Range<usize>>,
    /// From the word `constructor` up to its body.
    pub constructors: Vec<Range<usize>>,
}

/// Code that is nested too deeply gives an empty one.
pub fn outline(source: &str, path: &str) -> Outline {
    let arena = Allocator::default();
    let source_type = SourceType::from_path(path).unwrap_or_default();
    let lang =
        if source_type.is_typescript() && !source_type.is_jsx() { Lang::Ts } else { Lang::Jsx };
    with_stack(source, lang, || {
        let options = ParseOptions { preserve_parens: true, ..ParseOptions::default() };
        let parsed = Parser::new(&arena, source, source_type).with_options(options).parse();
        read(&parsed.program)
    })
    .unwrap_or_default()
}

fn read(program: &Program) -> Outline {
    let comments = program.comments.iter().map(|comment| range(comment.span)).collect();
    let mut outline = Outline { comments, ..Outline::default() };
    outline.visit_program(program);
    outline
}

fn range(span: Span) -> Range<usize> {
    span.start as usize..span.end as usize
}

impl<'a> Visit<'a> for Outline {
    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        self.function_bodies.extend(it.body.as_ref().map(|body| range(body.span)));
        walk::walk_function(self, it, flags);
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        self.function_bodies.push(range(it.body.span()));
        walk::walk_arrow_function_expression(self, it);
    }

    fn visit_class(&mut self, it: &Class<'a>) {
        if it.r#type == ClassType::ClassDeclaration {
            self.class_names.extend(it.id.as_ref().map(|name| range(name.span)));
        }
        walk::walk_class(self, it);
    }

    fn visit_class_body(&mut self, it: &ClassBody<'a>) {
        self.class_bodies.push(range(it.span));
        walk::walk_class_body(self, it);
    }

    fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
        if it.kind == MethodDefinitionKind::Constructor {
            let end = it.value.body.as_ref().map_or(it.value.span.end, |body| body.span.start);
            self.constructors.push(it.span.start as usize..end as usize);
        }
        walk::walk_method_definition(self, it);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_comments_and_bodies() {
        let source = "// é\nclass A { /* b */ constructor(a) {} }\nconst b = () => (a);\n";
        let Outline { comments, function_bodies, class_bodies, class_names, constructors } =
            outline(source, "a.ts");
        let texts = |places: Vec<Range<usize>>| -> Vec<&str> {
            places.into_iter().map(|place| &source[place]).collect()
        };
        assert_eq!(texts(comments), ["// é", "/* b */"]);
        assert_eq!(texts(function_bodies), ["{}", "(a)"]);
        assert_eq!(texts(class_bodies), ["{ /* b */ constructor(a) {} }"]);
        assert_eq!(texts(class_names), ["A"]);
        assert_eq!(texts(constructors), ["constructor(a) "]);
    }
}
