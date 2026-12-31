//! Elements and their attributes.

use codemap_text::count;
use oxc::ast::ast::{
    JSXAttributeItem, JSXAttributeName, JSXAttributeValue, JSXChild, JSXElement, JSXElementName,
    JSXFragment, JSXMemberExpression, JSXMemberExpressionObject, JSXOpeningElement,
};
use oxc::span::{GetSpan, Span};

use crate::component_file::Element;
use crate::context::{Context, columns};
use crate::rows::{JsxAttributeRow, JsxElementRow, JsxValueKind};

#[derive(Default)]
pub(crate) struct Jsx {
    open: Vec<u32>,
}

struct ElementName<'a> {
    name: &'a str,
    prefix: Option<&'a str>,
    is_lowercase: bool,
}

impl Jsx {
    pub(crate) fn enter_element<'a>(&mut self, cx: &mut Context<'a>, element: &'a JSXElement<'a>) {
        let opening = &element.opening_element;
        let name = element_name(cx, &opening.name);
        let is_closed = element.closing_element.is_none();
        let id = self.push(cx, element.span, opening.name.span(), &element.children, &name);
        let row = &mut cx.rows.jsx_elements[id as usize];
        row.is_self_closing = is_closed;
        push_attributes(cx, opening, id);
    }

    pub(crate) fn enter_fragment<'a>(
        &mut self,
        cx: &mut Context<'a>,
        fragment: &'a JSXFragment<'a>,
    ) {
        let name = ElementName { name: "", prefix: None, is_lowercase: false };
        let opening = fragment.opening_fragment.span;
        let id = self.push(cx, fragment.span, opening, &fragment.children, &name);
        cx.rows.jsx_elements[id as usize].is_fragment = true;
    }

    /// An element of a template. `name` is what the script calls the component.
    pub(crate) fn enter_tag<'a>(
        &mut self,
        cx: &mut Context<'a>,
        element: &Element<'a>,
        name: Option<&'a str>,
    ) {
        let namespace_prefix = element.written.rsplit_once('.').map(|(prefix, _)| prefix);
        let local_id = count(cx.rows.jsx_elements.len());
        let (line_start, line_end) = cx.line_range(element.span);
        let (start, column_end) = columns(&cx.lines, element.name_span);
        cx.rows.jsx_elements.push(JsxElementRow {
            component_name: name.unwrap_or(element.written),
            line_start,
            line_end,
            column_start: start.column,
            column_end,
            is_self_closing: element.end_name_span.is_none(),
            is_fragment: false,
            namespace_prefix,
            children_count: element.children,
            is_lowercase: name.is_none() && namespace_prefix.is_none(),
            local_id,
            parent_local_id: self.open.last().copied(),
        });
        self.open.push(local_id);
        for attribute in &element.attributes {
            let (start, column_end) = columns(&cx.lines, attribute.span);
            cx.rows.jsx_attributes.push(JsxAttributeRow {
                element_local_id: local_id,
                name: attribute.name,
                line: start.line,
                column_start: start.column,
                column_end,
                value_kind: attribute.value_kind,
                value_text: attribute.value_text,
            });
        }
    }

    fn push<'a>(
        &mut self,
        cx: &mut Context<'a>,
        span: Span,
        name_span: Span,
        children: &'a [JSXChild<'a>],
        name: &ElementName<'a>,
    ) -> u32 {
        let local_id = count(cx.rows.jsx_elements.len());
        let (line_start, line_end) = cx.line_range(span);
        let is_element =
            |child: &&JSXChild| matches!(child, JSXChild::Element(_) | JSXChild::Fragment(_));
        cx.rows.jsx_elements.push(JsxElementRow {
            component_name: name.name,
            line_start,
            line_end,
            column_start: cx.lines.column(line_start, name_span.start),
            column_end: cx.lines.column(line_start, name_span.end),
            is_self_closing: false,
            is_fragment: false,
            namespace_prefix: name.prefix,
            children_count: count(children.iter().filter(is_element).count()),
            is_lowercase: name.is_lowercase,
            local_id,
            parent_local_id: self.open.last().copied(),
        });
        self.open.push(local_id);
        local_id
    }

    pub(crate) fn exit(&mut self) {
        self.open.pop();
    }
}

fn element_name<'a>(cx: &Context<'a>, name: &'a JSXElementName<'a>) -> ElementName<'a> {
    let plain =
        |name: &'a str| ElementName { name, prefix: None, is_lowercase: starts_lowercase(name) };
    match name {
        JSXElementName::Identifier(name) => plain(name.name.as_str()),
        JSXElementName::IdentifierReference(name) => plain(name.name.as_str()),
        JSXElementName::ThisExpression(_) => plain("this"),
        JSXElementName::NamespacedName(name) => {
            let prefix = name.namespace.name.as_str();
            ElementName {
                name: cx.arena.alloc_concat_strs_array([prefix, ":", name.name.name.as_str()]),
                prefix: Some(prefix),
                is_lowercase: false,
            }
        }
        JSXElementName::MemberExpression(member) => {
            let prefix = member_object(cx, member);
            let name = member.property.name.as_str();
            ElementName {
                name: cx.arena.alloc_concat_strs_array([prefix, ".", name]),
                prefix: Some(prefix),
                is_lowercase: false,
            }
        }
    }
}

pub(crate) fn starts_lowercase(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_lowercase())
}

fn member_object<'a>(cx: &Context<'a>, member: &'a JSXMemberExpression<'a>) -> &'a str {
    match &member.object {
        JSXMemberExpressionObject::IdentifierReference(name) => name.name.as_str(),
        JSXMemberExpressionObject::ThisExpression(_) => "this",
        JSXMemberExpressionObject::MemberExpression(inner) => {
            let prefix = member_object(cx, inner);
            cx.arena.alloc_concat_strs_array([prefix, ".", inner.property.name.as_str()])
        }
    }
}

fn push_attributes<'a>(cx: &mut Context<'a>, opening: &'a JSXOpeningElement<'a>, element: u32) {
    for item in &opening.attributes {
        let (name, span, value_kind, value_text) = match item {
            JSXAttributeItem::SpreadAttribute(spread) => {
                let text = cx.text(spread.argument.span());
                ("…spread", spread.span, JsxValueKind::Spread, Some(text))
            }
            JSXAttributeItem::Attribute(attribute) => {
                let (name, span) = match &attribute.name {
                    JSXAttributeName::Identifier(name) => (name.name.as_str(), name.span),
                    JSXAttributeName::NamespacedName(name) => {
                        let parts = [name.namespace.name.as_str(), ":", name.name.name.as_str()];
                        (cx.arena.alloc_concat_strs_array(parts), name.span)
                    }
                };
                let (kind, text) = attribute_value(cx, attribute.value.as_ref());
                (name, span, kind, text)
            }
        };
        let (start, column_end) = columns(&cx.lines, span);
        cx.rows.jsx_attributes.push(JsxAttributeRow {
            element_local_id: element,
            name,
            line: start.line,
            column_start: start.column,
            column_end,
            value_kind,
            value_text,
        });
    }
}

fn attribute_value<'a>(
    cx: &Context<'a>,
    value: Option<&'a JSXAttributeValue<'a>>,
) -> (JsxValueKind, Option<&'a str>) {
    match value {
        None => (JsxValueKind::Boolean, None),
        Some(JSXAttributeValue::StringLiteral(text)) => {
            (JsxValueKind::String, Some(cx.string(text.value)))
        }
        Some(JSXAttributeValue::ExpressionContainer(container)) => {
            (JsxValueKind::Expression, Some(cx.text(container.expression.span())))
        }
        Some(value @ (JSXAttributeValue::Element(_) | JSXAttributeValue::Fragment(_))) => {
            (JsxValueKind::Element, Some(cx.text(value.span())))
        }
    }
}
