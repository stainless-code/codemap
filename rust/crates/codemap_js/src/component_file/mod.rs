//! Files that are one component, with a script and a template: Vue.
//!
//! The component is a function with the name of its file. The code that runs for
//! each use of it is its body, and so is the template. All of it is read at the
//! place where it stands in the file.

mod code;
mod html_names;
mod props;
mod vue;
mod walk;

use codemap_text::js;
use oxc::allocator::Allocator;
use oxc::ast::ast::{ArrowFunctionExpression, Expression};
use oxc::span::Span;

use crate::parse::Parsed;
use crate::rows::JsxValueKind;

pub use html_names::is_html;
pub(crate) use vue::read as read_vue;

pub(crate) struct ComponentFile<'a> {
    pub name: &'a str,
    pub script: Parsed<'a>,
    /// The script whose code runs for each use. Its names are those of the
    /// template too.
    pub setup: Option<Span>,
    /// `T extends Item` in `<script setup generic="T extends Item">`, as those
    /// of a function.
    pub generics: Option<&'a ArrowFunctionExpression<'a>>,
    pub template: Vec<Part<'a>>,
}

pub(crate) enum Part<'a> {
    Code(&'a Expression<'a>),
    /// `v-model="name"` reads and writes it.
    Written(&'a Expression<'a>),
    Name(Name<'a>),
    /// Names that only the parts in it see, as the parameters of a function.
    Names {
        function: &'a ArrowFunctionExpression<'a>,
        inside: Vec<Self>,
    },
    Element(Element<'a>),
}

/// A name of the script that isn't written as code: `ref="input"`.
pub(crate) struct Name<'a> {
    pub text: &'a str,
    pub span: Span,
    /// `:total` for `:total="total"`
    pub is_shorthand: bool,
    /// It may also be something else than a name of the script.
    pub only_if_declared: bool,
}

pub(crate) struct Element<'a> {
    /// What the script may call the component, the best one first. Nothing for
    /// an element of HTML, and for `<Form.Item>`, whose name is one of `parts`.
    pub names: Vec<&'a str>,
    pub written: &'a str,
    pub name_span: Span,
    pub end_name_span: Option<Span>,
    pub span: Span,
    pub children: u32,
    pub attributes: Vec<Attribute<'a>>,
    pub parts: Vec<Part<'a>>,
}

pub(crate) struct Attribute<'a> {
    pub name: &'a str,
    pub span: Span,
    pub value_kind: JsxValueKind,
    pub value_text: Option<&'a str>,
}

/// `Shop` for `src/Shop.vue`
fn name_of(path: &str) -> &str {
    let file = path.rsplit('/').next().unwrap_or(path);
    file.rsplit_once('.').map_or(file, |(name, _)| name)
}

/// `source` with a space for each byte outside of `spans`, so that every byte of
/// code stays where it is.
fn only(source: &str, spans: &[Span]) -> String {
    let mut code = String::with_capacity(source.len());
    let mut at = 0;
    for span in spans {
        blank(&source[at..span.start as usize], &mut code);
        code.push_str(span.source_text(source));
        at = span.end as usize;
    }
    blank(&source[at..], &mut code);
    code
}

fn blank(text: &str, out: &mut String) {
    out.extend(text.bytes().map(|byte| if byte == b'\n' { '\n' } else { ' ' }));
}

/// `myShop` for `my-shop`
fn camel_case<'a>(arena: &'a Allocator, name: &'a str) -> &'a str {
    if !name.contains('-') {
        return name;
    }
    let mut out = String::with_capacity(name.len());
    let mut is_start = false;
    for character in name.chars() {
        if character == '-' {
            is_start = true;
        } else if is_start {
            out.extend(character.to_uppercase());
            is_start = false;
        } else {
            out.push(character);
        }
    }
    arena.alloc_str(&out)
}

fn capitalized<'a>(arena: &'a Allocator, name: &'a str) -> &'a str {
    let mut characters = name.chars();
    match characters.next() {
        Some(first) if first.is_lowercase() => {
            let mut out: String = first.to_uppercase().collect();
            out.push_str(characters.as_str());
            arena.alloc_str(&out)
        }
        _ => name,
    }
}

/// Without the spaces around it.
fn trimmed(source: &str, span: Span) -> Span {
    let text = span.source_text(source);
    let start = js::spaces(text);
    let end = js::trim_end(&text[start..]).len();
    let start = span.start + codemap_text::count(start);
    Span::new(start, start + codemap_text::count(end))
}
