//! A file as a list of tokens, for finding copied code: one for each node of
//! ESTree and one for its end, with `f:` and the name of the field in between.
//!
//! oxc knows how to write ESTree, so it writes that list too: [`Walk`] is an
//! output format, like JSON.

mod shapes;
mod text;

use std::fmt::Write;

use oxc_data_structures::code_buffer::CodeBuffer;
use oxc_estree::{
    CompactFormatter, ConfigNoFixes, ESTree, ESTreeSpan, SequenceSerializer, Serializer,
    StructSerializer,
};

use crate::parse::Parsed;
use codemap_text::{CloneTokens, Lines};
use shapes::{Shape, TokenKind, shape_of};
use text::hashed;

#[derive(Clone, Copy)]
struct Token {
    text: Text,
    line: u32,
}

/// Inside of quotes, this is JSON.
#[derive(Clone, Copy)]
enum Text {
    Fixed(&'static str),
    Field(&'static str),
    /// From where to where it goes in [`Walk::texts`].
    Own(usize, usize),
}

const END: Text = Text::Fixed("/");
const HOLE: Text = Text::Fixed("hole");
/// Until oxc has written the fields that the token depends on.
const UNKNOWN: Text = Text::Fixed("");

pub(crate) fn clone_tokens(parsed: &Parsed<'_>, lines: &Lines) -> CloneTokens {
    let mut walk = Walk {
        lines,
        is_ts: parsed.lang.is_ts(),
        tokens: Vec::new(),
        texts: String::new(),
        plain: CodeBuffer::new(),
        formatter: CompactFormatter,
        values: Vec::new(),
        own_tokens: Vec::new(),
        place: Place::Field,
    };
    parsed.program.serialize(&mut walk);
    walk.finish()
}

struct Walk<'l> {
    lines: &'l Lines,
    is_ts: bool,
    tokens: Vec<Token>,
    texts: String,
    /// oxc writes plain values here.
    plain: CodeBuffer,
    formatter: CompactFormatter,
    /// Where the values for the parts of the open nodes are in `plain`.
    values: Vec<(usize, usize)>,
    /// The tokens with the line of an open node. oxc gives the line at its end.
    own_tokens: Vec<usize>,
    /// Of the node that comes next.
    place: Place,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    Field,
    List,
    ArrowBody,
}

impl Walk<'_> {
    /// Adds a token that starts where the open node starts.
    fn push_own(&mut self, text: Text) {
        self.own_tokens.push(self.tokens.len());
        self.tokens.push(Token { text, line: 0 });
    }

    fn write_plain(&mut self, value: &(impl ESTree + ?Sized)) -> (usize, usize) {
        let start = self.plain.len();
        value.serialize(&mut *self);
        (start, self.plain.len())
    }

    fn finish(self) -> CloneTokens {
        let mut tokens = String::with_capacity(self.tokens.len() * 10);
        let mut lines = String::with_capacity(self.tokens.len() * 5);
        for (at, Token { text, line }) in self.tokens.iter().enumerate() {
            let before = if at == 0 { "[" } else { "," };
            for part in match *text {
                Text::Fixed(text) => [before, "\"", text, "\""],
                Text::Field(name) => [before, "\"f:", name, "\""],
                Text::Own(start, end) => [before, "\"", &self.texts[start..end], "\""],
            } {
                tokens.push_str(part);
            }
            write!(lines, "{before}{line}").expect("a string takes everything");
        }
        for list in [&mut tokens, &mut lines] {
            list.push_str(if self.tokens.is_empty() { "[]" } else { "]" });
        }
        CloneTokens { count: codemap_text::count(self.tokens.len()), tokens, lines }
    }
}

impl<'w, 'l> Serializer for &'w mut Walk<'l> {
    type Formatter = CompactFormatter;
    type SequenceSerializer = Items<'w, 'l>;
    type StructSerializer = Fields<'w, 'l>;

    fn include_ts_fields(&self) -> bool {
        self.is_ts
    }

    fn ranges(&self) -> bool {
        false
    }

    fn serialize_struct(self) -> Fields<'w, 'l> {
        let first_value = self.values.len();
        let first_own = self.own_tokens.len();
        let start = self.tokens.len();
        Fields { walk: self, shape: None, first_value, first_own, start, lines: (0, 0) }
    }

    fn serialize_sequence(self) -> Items<'w, 'l> {
        Items { walk: self }
    }

    fn record_fix_path(&mut self) {}

    fn buffer_mut(&mut self) -> &mut CodeBuffer {
        &mut self.plain
    }

    fn buffer_and_formatter_mut(&mut self) -> (&mut CodeBuffer, &mut CompactFormatter) {
        (&mut self.plain, &mut self.formatter)
    }
}

struct Items<'w, 'l> {
    walk: &'w mut Walk<'l>,
}

impl SequenceSerializer for Items<'_, '_> {
    fn serialize_element<T: ESTree + ?Sized>(&mut self, value: &T) {
        self.walk.place = Place::List;
        let (start, end) = self.walk.write_plain(value);
        // A node would have written its type first.
        if &self.walk.plain.as_str()[start..end] == "null" {
            self.walk.push_own(HOLE);
        }
    }

    fn end(self) {}
}

struct Fields<'w, 'l> {
    walk: &'w mut Walk<'l>,
    /// `None` for what isn't a node, such as `{ pattern, flags }`. Its values are
    /// written one after the other.
    shape: Option<Shape>,
    first_value: usize,
    first_own: usize,
    /// The place of the token of this node.
    start: usize,
    /// The first and the last one.
    lines: (u32, u32),
}

impl Fields<'_, '_> {
    fn begin(&mut self, node_type: &(impl ESTree + ?Sized)) {
        let place = self.walk.place;
        let (start, end) = self.walk.write_plain(node_type);
        let name = self.walk.plain.as_str()[start..end].trim_matches('"');
        let mut shape = shape_of(name);
        if shape.kind == TokenKind::Block {
            let is_counted = place != Place::Field;
            shape.kind = if is_counted { TokenKind::Named("block") } else { TokenKind::Nothing };
        }
        self.walk.values.resize(self.first_value + shape.parts.len(), (0, 0));
        if matches!(shape.kind, TokenKind::Named(_) | TokenKind::JsxContainer) {
            self.walk.push_own(UNKNOWN);
        }
        self.shape = Some(shape);
    }

    fn child(&mut self, key: &'static str, shape: &Shape, value: &(impl ESTree + ?Sized)) {
        let is_arrow_body = shape.kind == TokenKind::Named("fn:arrow") && key == "body";
        let has_marker = shape.children.len() > 1;
        if has_marker {
            self.walk.push_own(Text::Field(key));
        }
        let before = self.walk.tokens.len();
        self.walk.place = if is_arrow_body { Place::ArrowBody } else { Place::Field };
        value.serialize(&mut *self.walk);
        if has_marker && self.walk.tokens.len() == before {
            self.walk.tokens.pop();
            self.walk.own_tokens.pop();
        }
    }

    /// The JSON of a part.
    fn value(&self, index: usize) -> &str {
        let (start, end) = self.walk.values[self.first_value + index];
        &self.walk.plain.as_str()[start..end]
    }

    fn literal(&self) -> String {
        let [value, raw, regex, bigint] = [0, 1, 2, 3].map(|index| self.value(index));
        let raw = raw.trim_matches('"');
        match value.as_bytes().first() {
            _ if !regex.is_empty() => {
                let (pattern, flags) = text::strings(regex);
                hashed("lit:re:", pattern.chain([u16::from(b'/')]).chain(flags))
            }
            Some(b'"') => hashed("lit:s:", text::units(value)),
            Some(b't' | b'f') => format!("lit:b:{value}"),
            Some(b'n') if bigint.is_empty() => "lit:null".to_owned(),
            Some(b'n') => format!("lit:big:{raw}"),
            _ => format!("lit:n:{raw}"),
        }
    }

    /// The text of the token, if the node has one.
    fn token(&mut self, shape: &Shape) -> Option<Text> {
        let text = match shape.kind {
            TokenKind::Nothing | TokenKind::Block => return None,
            TokenKind::Named(name) if shape.parts.is_empty() => return Some(Text::Fixed(name)),
            TokenKind::Named(name) => {
                let Walk { texts, values, plain, .. } = &mut *self.walk;
                let before = texts.len();
                texts.push_str(name);
                for (part, &(start, end)) in shape.parts.iter().zip(&values[self.first_value..]) {
                    part.write(&plain.as_str()[start..end], texts);
                }
                return Some(Text::Own(before, texts.len()));
            }
            TokenKind::Definite => {
                return (self.value(0) == "true").then_some(Text::Fixed("var:decl:definite"));
            }
            TokenKind::JsxContainer => {
                let is_empty = self.walk.tokens.len() == self.start + 1;
                return (!is_empty).then_some(Text::Fixed("jsx:expr"));
            }
            TokenKind::Literal => self.literal(),
            // `raw` and then `cooked`
            TokenKind::Template => hashed("tpl:", text::strings(self.value(0)).0),
            TokenKind::JsxText => {
                let shown = text::shown_by_react(&text::units(self.value(0)).collect::<Vec<_>>());
                if shown.is_empty() {
                    return None;
                }
                hashed("lit:jsx:", shown.into_iter())
            }
        };
        let texts = &mut self.walk.texts;
        texts.push_str(&text);
        Some(Text::Own(texts.len() - text.len(), texts.len()))
    }
}

impl StructSerializer for Fields<'_, '_> {
    type Config = ConfigNoFixes;
    type Formatter = CompactFormatter;

    fn serialize_field<T: ESTree + ?Sized>(&mut self, key: &'static str, value: &T) {
        let Some(shape) = self.shape else {
            if key == "type" {
                self.begin(value);
            } else {
                value.serialize(&mut *self.walk);
            }
            return;
        };
        if shape.children.contains(&key) {
            self.child(key, &shape, value);
        } else if let Some(index) = shape.parts.iter().position(|part| part.field() == key) {
            self.walk.values[self.first_value + index] = self.walk.write_plain(value);
        }
    }

    fn serialize_js_field<T: ESTree + ?Sized>(&mut self, key: &'static str, value: &T) {
        if !self.walk.is_ts {
            self.serialize_field(key, value);
        }
    }

    fn serialize_ts_field<T: ESTree + ?Sized>(&mut self, key: &'static str, value: &T) {
        if self.walk.is_ts {
            self.serialize_field(key, value);
        }
    }

    fn serialize_span<S: ESTreeSpan>(&mut self, span: S) {
        let [start, end] = span.range();
        self.lines = (self.walk.lines.line(start), self.walk.lines.line(end));
    }

    fn end(mut self) {
        let Some(shape) = self.shape else { return };
        let text = self.token(&shape);
        let (mut first_line, last_line) = self.lines;
        let Walk { tokens, own_tokens, values, .. } = &mut *self.walk;
        // The decorators of `@Injectable() export class A {}` are in the class,
        // but before it.
        let own = &own_tokens[self.first_own..];
        let first_part = (self.start..).zip(own).take_while(|(at, own)| at == *own).count();
        if let Some(part) = tokens.get(self.start + first_part) {
            first_line = first_line.min(part.line);
        }
        for own in own_tokens.drain(self.first_own..) {
            tokens[own].line = first_line;
        }
        values.truncate(self.first_value);
        let is_there = matches!(shape.kind, TokenKind::Named(_) | TokenKind::JsxContainer);
        match text {
            Some(text) if is_there => tokens[self.start].text = text,
            Some(text) => tokens.insert(self.start, Token { text, line: first_line }),
            None if is_there => tokens.truncate(self.start),
            None => {}
        }
        if text.is_some() {
            tokens.push(Token { text: END, line: last_line });
        }
    }

    fn include_ts_fields(&self) -> bool {
        self.walk.is_ts
    }

    fn ranges(&self) -> bool {
        false
    }
}
