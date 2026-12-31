//! What the template of a Vue file does with the names of its script.
//! <https://vuejs.org/api/built-in-directives.html>

use oxc::allocator::Allocator;
use oxc::span::Span;
use oxc_htmlish_parser::ast::{
    self as html, Attribute as Written, AttributeKind, ElementKind, Interpolation, NodeId,
    NodeKind, Root, VueDirective,
};
use oxc_htmlish_parser::{Dialect, Parser, Span as Place};

use super::code::Pieces;
use super::{
    Attribute, ComponentFile, Element, Name, Part, camel_case, capitalized, is_html, name_of, only,
    trimmed,
};
use crate::parse::{self, Lang};
use crate::rows::JsxValueKind;

/// Elements in elements. Each level takes stack, here and in the walk.
const DEEPEST: u32 = 256;

struct Template<'a, 'r> {
    pieces: Pieces<'a>,
    root: &'r Root<'a>,
}

struct TooDeep;

/// Nothing for a file of which a part can't be read here: broken markup, a
/// template in Pug, a script in another file.
pub(crate) fn read<'a>(
    arena: &'a Allocator,
    source: &'a str,
    path: &'a str,
) -> Option<ComponentFile<'a>> {
    let root = Parser::new(arena, source, Dialect::Vue).parse().ok()?;
    if !root.vue.sfc {
        return None;
    }
    let mut scripts = Vec::new();
    let mut lang = None;
    let mut setup = None;
    let mut template = None;
    let mut styles = Vec::new();
    let mut generics = None;
    for (id, node) in root.children(NodeId::DOCUMENT) {
        let NodeKind::Element(element) = &node.kind else { continue };
        if element.kind != ElementKind::RootBlock {
            continue;
        }
        let attribute = |name| attribute(source, element, name);
        match element.key {
            "script" => {
                if attribute("src").is_some() {
                    return None;
                }
                lang = lang.or_else(|| attribute("lang"));
                let code = content(element, node.span);
                if attribute("setup").is_some() {
                    setup = Some(code);
                    let generic =
                        element.attributes.iter().find(|one| one.name.slice(source) == "generic");
                    generics = generic.and_then(|one| Some(place(one.value?.span)));
                }
                scripts.push(code);
            }
            "template" => {
                let is_html = matches!(attribute("lang"), None | Some("" | "html"));
                if !is_html || attribute("src").is_some() {
                    return None;
                }
                template = template.or(Some(id));
            }
            "style" => styles.push(content(element, node.span)),
            _ => {}
        }
    }
    let lang = match lang {
        None | Some("" | "js") => Lang::Js,
        Some("ts") => Lang::Ts,
        Some("tsx") => Lang::Tsx,
        Some("jsx") => Lang::Jsx,
        Some(_) => return None,
    };
    let code = arena.alloc_str(&only(source, &scripts));
    let mut script = parse::parse(arena, code, lang);
    let pieces = Pieces { arena, source, errors: Vec::new() };
    let mut reader = Template { pieces, root: &root };
    let mut parts = Vec::new();
    if let Some(template) = template {
        reader.children(template, &mut parts, 0).ok()?;
    }
    let generics = generics.and_then(|generics| reader.pieces.type_parameters(generics));
    for style in styles {
        parts.extend(reader.pieces.bound_in(style).into_iter().map(Part::Code));
    }
    script.errors.append(&mut reader.pieces.errors);
    Some(ComponentFile { name: name_of(path), script, setup, generics, template: parts })
}

/// The value, or an empty text for an attribute without one.
fn attribute<'a>(source: &'a str, element: &html::Element, name: &str) -> Option<&'a str> {
    let found = element.attributes.iter().find(|one| one.name.slice(source) == name)?;
    Some(found.value.map_or("", |value| value.span.slice(source)))
}

/// Between the tags.
fn content(element: &html::Element, whole: Place) -> Span {
    let end = element.end_tag.map_or(whole.end, |tag| tag.span.start);
    Span::new(element.start_tag.end, end.max(element.start_tag.end))
}

fn place(span: Place) -> Span {
    Span::new(span.start, span.end)
}

impl<'a> Template<'a, '_> {
    fn text(&self, span: Place) -> &'a str {
        self.pieces.text(place(span))
    }

    fn camel(&self, span: Place) -> &'a str {
        camel_case(self.pieces.arena, self.text(span))
    }

    fn children(&mut self, id: NodeId, out: &mut Vec<Part<'a>>, depth: u32) -> Result<(), TooDeep> {
        if depth > DEEPEST {
            return Err(TooDeep);
        }
        let root = self.root;
        for (child, node) in root.children(id) {
            match &node.kind {
                NodeKind::Interpolation(_) => self.code(Interpolation::expression(node.span), out),
                NodeKind::Element(element) => {
                    self.element(child, element, place(node.span), out, depth)?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn code(&mut self, span: Place, out: &mut Vec<Part<'a>>) {
        let span = trimmed(self.pieces.source, place(span));
        if !span.is_empty() {
            out.extend(self.pieces.expression(span).map(Part::Code));
        }
    }

    fn element(
        &mut self,
        id: NodeId,
        element: &html::Element<'a>,
        span: Span,
        out: &mut Vec<Part<'a>>,
        depth: u32,
    ) -> Result<(), TooDeep> {
        let mut parts = Vec::new();
        let mut attributes = Vec::new();
        let mut loops = None;
        let mut slot = None;
        for attribute in &element.attributes {
            let AttributeKind::Vue(directive) = &attribute.kind else {
                self.plain(attribute, &mut attributes, &mut parts);
                continue;
            };
            let value = attribute
                .value
                .map(|value| trimmed(self.pieces.source, place(value.span)))
                .filter(|value| !value.is_empty());
            match self.text(directive.name) {
                "for" => loops = directive.for_expression.as_deref(),
                "slot" | "#" => {
                    slot = value;
                    self.argument(directive, &mut parts);
                }
                name => self.directive(name, directive, value, &mut attributes, &mut parts),
            }
        }
        let children =
            self.root.children(id).filter(|(_, child)| matches!(child.kind, NodeKind::Element(_)));
        let children = codemap_text::count(children.count());
        let mut inside = Vec::new();
        self.children(id, &mut inside, depth + 1)?;
        match slot.and_then(|slot| self.pieces.parameters(slot)) {
            Some(function) => parts.push(Part::Names { function, inside }),
            None => parts.append(&mut inside),
        }
        let written = self.text(element.name);
        // `<Form.Item>` is code: a member of what the script calls `Form`.
        if written.contains('.') && !written.contains('-') {
            for tag in std::iter::once(element.name).chain(element.end_tag.map(|tag| tag.name)) {
                self.code(tag, &mut parts);
            }
        }
        let element = Part::Element(Element {
            names: self.names(element.name),
            written,
            name_span: place(element.name),
            end_name_span: element.end_tag.map(|tag| place(tag.name)),
            span,
            children,
            attributes,
            parts,
        });
        let Some(loops) = loops else {
            out.push(element);
            return Ok(());
        };
        self.code(loops.source, out);
        match self.pieces.parameters(place(loops.aliases)) {
            Some(function) => out.push(Part::Names { function, inside: vec![element] }),
            None => out.push(element),
        }
        Ok(())
    }

    /// The compiler looks for the name as it is written, then for `myShop`,
    /// then for `MyShop`.
    fn names(&self, name: Place) -> Vec<&'a str> {
        let written = self.text(name);
        if is_html(written) || written.contains('.') {
            return Vec::new();
        }
        let camel = self.camel(name);
        let mut names = vec![capitalized(self.pieces.arena, camel), camel, written];
        names.dedup();
        names
    }

    /// `title="Shop"`, or `ref="input"` for `const input = ref()`.
    fn plain(
        &self,
        attribute: &Written<'a>,
        attributes: &mut Vec<Attribute<'a>>,
        parts: &mut Vec<Part<'a>>,
    ) {
        let value = attribute.value.map(|value| place(value.span));
        let text = value.map(|value| self.pieces.text(value));
        if self.text(attribute.name) == "ref"
            && let (Some(name), Some(span)) = (text, value)
        {
            parts.push(Part::Name(Name {
                text: name,
                span,
                is_shorthand: false,
                only_if_declared: true,
            }));
        }
        attributes.push(Attribute {
            name: self.camel(attribute.name),
            span: place(attribute.name),
            value_kind: if text.is_some() { JsxValueKind::String } else { JsxValueKind::Boolean },
            value_text: text,
        });
    }

    fn directive(
        &mut self,
        name: &'a str,
        directive: &VueDirective<'a>,
        value: Option<Span>,
        attributes: &mut Vec<Attribute<'a>>,
        parts: &mut Vec<Part<'a>>,
    ) {
        self.argument(directive, parts);
        let argument = directive.argument.filter(|argument| !argument.dynamic);
        let given = argument.map(|argument| (self.camel(argument.span), place(argument.span)));
        let mut add = |name, span| {
            attributes.push(Attribute {
                name,
                span,
                value_kind: JsxValueKind::Expression,
                value_text: value.map(|value| self.pieces.text(value)),
            });
        };
        match name {
            "bind" if directive.argument.is_none() => {
                attributes.push(Attribute {
                    name: "…spread",
                    span: place(directive.name),
                    value_kind: JsxValueKind::Spread,
                    value_text: value.map(|value| self.pieces.text(value)),
                });
                parts.extend(self.read(value).map(Part::Code));
            }
            ":" | "." | "bind" => {
                if let Some((name, span)) = given {
                    add(name, span);
                    if value.is_none() {
                        let is_shorthand = true;
                        let only_if_declared = false;
                        parts.push(Part::Name(Name {
                            text: name,
                            span,
                            is_shorthand,
                            only_if_declared,
                        }));
                    }
                }
                parts.extend(self.read(value).map(Part::Code));
            }
            "@" | "on" => {
                if let Some((name, span)) = given {
                    add(self.pieces.arena.alloc_concat_strs_array(["@", name]), span);
                }
                // Without an event, it takes an object of them.
                let handler = match given {
                    Some(_) => value.and_then(|value| self.pieces.handler(value)),
                    None => self.read(value),
                };
                parts.extend(handler.map(Part::Code));
            }
            "model" => {
                let (name, span) = given.unwrap_or_else(|| ("modelValue", place(directive.name)));
                add(name, span);
                parts.extend(self.read(value).map(Part::Written));
            }
            "if" | "else-if" | "else" | "show" | "html" | "text" | "memo" | "once" | "pre"
            | "cloak" => parts.extend(self.read(value).map(Part::Code)),
            _ => {
                // `v-focus` is `vFocus` in the script.
                let own = self.pieces.arena.alloc_concat_strs_array(["v-", name]);
                parts.push(Part::Name(Name {
                    text: camel_case(self.pieces.arena, own),
                    span: Span::new(directive.name.start - 2, directive.name.end),
                    is_shorthand: false,
                    only_if_declared: true,
                }));
                parts.extend(self.read(value).map(Part::Code));
            }
        }
    }

    fn read(&mut self, value: Option<Span>) -> Option<&'a oxc::ast::ast::Expression<'a>> {
        self.pieces.expression(value?)
    }

    /// `key` in `:[key]="value"`
    fn argument(&mut self, directive: &VueDirective<'a>, parts: &mut Vec<Part<'a>>) {
        if let Some(argument) = directive.argument.filter(|argument| argument.dynamic) {
            self.code(Place::new(argument.span.start + 1, argument.span.end - 1), parts);
        }
    }
}
