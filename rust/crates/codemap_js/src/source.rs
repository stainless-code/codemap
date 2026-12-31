//! The tree of one file, for questions that the index can't answer.

use oxc::allocator::Allocator;
use oxc::ast::ast::{BinaryOperator, Expression, Program};
use oxc::str::JSStr;

use crate::component_file;
use crate::depth::Stack;
use crate::parse::{self, Lang, Parsed};
use crate::script_parts::PartKind;
use codemap_text::Lines;

pub struct Source<'a> {
    pub text: &'a str,
    pub program: &'a Program<'a>,
    stack: Stack,
    /// Then the tree isn't complete.
    pub has_errors: bool,
    pub lines: Lines,
}

impl<'a> Source<'a> {
    /// Nothing for a file in another language.
    pub fn read(arena: &'a Allocator, path: &str, text: &'a str) -> Option<Self> {
        let ending = path.rsplit_once('.')?.1;
        let ending = ending.strip_prefix(['c', 'm']).unwrap_or(ending);
        let is_script = matches!(ending, "js" | "jsx" | "ts" | "tsx");
        is_script.then(|| Self::parse(arena, text, Lang::of(path)))
    }

    /// Like [`Self::read`], and for a Vue file the scripts in it. Every byte
    /// stands where it does in the file.
    pub fn read_with_components(arena: &'a Allocator, path: &str, text: &'a str) -> Option<Self> {
        if PartKind::of(path) != Some(PartKind::Vue) {
            return Self::read(arena, path, text);
        }
        let stack = Stack::for_code(text, Lang::Ts)?;
        let path = arena.alloc_str(path);
        let script = stack.run(|| component_file::read_vue(arena, text, path))?.script;
        Some(Self {
            text,
            stack,
            program: script.program,
            has_errors: !script.errors.is_empty(),
            lines: Lines::of(text),
        })
    }

    /// The scripts in a Vue, Svelte, Astro or MDX file, at their places.
    pub fn read_script_parts(arena: &'a Allocator, path: &str, text: &str) -> Option<Self> {
        let script = PartKind::of(path)?.code(text);
        Some(Self::parse(arena, arena.alloc_str(&script.code), script.lang))
    }

    fn parse(arena: &'a Allocator, text: &'a str, lang: Lang) -> Self {
        let stack = Stack::for_code(text, lang);
        let parsed = match stack {
            Some(stack) => stack.run(|| parse::parse(arena, text, lang)),
            None => Parsed::too_deep(arena, lang),
        };
        Self {
            text,
            stack: stack.unwrap_or(Stack::SMALLEST),
            program: parsed.program,
            has_errors: !parsed.errors.is_empty(),
            lines: Lines::of(text),
        }
    }

    /// Every walk over the tree goes through this: deeply nested code needs a
    /// large stack.
    pub fn walk<T>(&self, walk: impl FnOnce(&'a Program<'a>) -> T) -> T {
        self.stack.run(|| walk(self.program))
    }
}

/// The text of a string, a template without holes, or a sum of both.
pub fn string_text<'a>(arena: &'a Allocator, node: &Expression<'a>) -> Option<&'a str> {
    match node {
        Expression::StringLiteral(literal) => Some(string(arena, literal.value)),
        Expression::TemplateLiteral(template) if template.expressions.is_empty() => {
            template.quasis.first()?.value.cooked.map(|text| string(arena, text))
        }
        Expression::BinaryExpression(sum) if sum.operator == BinaryOperator::Addition => {
            let left = string_text(arena, &sum.left)?;
            Some(arena.alloc_concat_strs_array([left, string_text(arena, &sum.right)?]))
        }
        _ => None,
    }
}

/// A lone half of a surrogate pair becomes U+FFFD, as in the index.
pub fn string<'a>(arena: &'a Allocator, text: JSStr<'a>) -> &'a str {
    text.as_str().unwrap_or_else(|| {
        let text: String =
            text.chars().map(|c| c.to_char().unwrap_or(char::REPLACEMENT_CHARACTER)).collect();
        arena.alloc_str(&text)
    })
}
