//! A hash that is the same for two functions with the same structure, whatever
//! their names and literals are.
//!
//! The TypeScript version hashes a text that names every node of ESTree with its
//! fields, sorted by name. oxc knows how to write ESTree, so it writes that text
//! here too: `CanonicalText` is an output format, like JSON.

use oxc_data_structures::code_buffer::CodeBuffer;
use oxc_estree::{
    CompactFormatter, ConfigNoFixes, ESTree, ESTreeSpan, SequenceSerializer, Serializer,
    StructSerializer,
};
use sha2::{Digest, Sha256};

const NULLISH: &str = "Literal:nullish";

/// Says nothing about the structure.
fn is_skipped(field: &str) -> bool {
    matches!(
        field,
        "bigint"
            | "cooked"
            | "decorators"
            | "flags"
            | "optional"
            | "raw"
            | "regex"
            | "returnType"
            | "typeAnnotation"
            | "typeParameters"
    )
}

/// The text of the function at hand. Its memory is used again for the next one.
pub struct CanonicalText {
    out: String,
    is_ts: bool,
    /// In what a `return` gives back, `undefined`, `null` and `void 0` are the same.
    is_returned: bool,
    /// The last node was the number 0.
    is_zero: bool,
    /// oxc writes plain values here, and only a few of them matter.
    plain: CodeBuffer,
    formatter: CompactFormatter,
    /// Where the fields of the open nodes start in `out`.
    fields: Vec<Field>,
    /// To bring them in order.
    sorted: String,
}

/// The name and the value of a field, as bytes of `out`.
struct Field {
    key: &'static str,
    start: usize,
    /// Known once the next field starts.
    end: usize,
}

/// More would only keep memory of a large file.
const MOST_PLAIN_BYTES: usize = 1 << 20;

impl CanonicalText {
    pub fn new(is_ts: bool) -> Self {
        Self {
            out: String::new(),
            is_ts,
            is_returned: false,
            is_zero: false,
            plain: CodeBuffer::new(),
            formatter: CompactFormatter,
            fields: Vec::new(),
            sorted: String::new(),
        }
    }

    pub fn hash(&mut self, body: &impl ESTree) -> String {
        self.out.clear();
        if self.plain.len() > MOST_PLAIN_BYTES {
            self.plain = CodeBuffer::new();
        }
        body.serialize(&mut *self);
        let mut hex = String::with_capacity(64);
        for byte in Sha256::digest(self.out.as_bytes()) {
            for half in [byte >> 4, byte & 15] {
                hex.push(char::from_digit(u32::from(half), 16).expect("half a byte"));
            }
        }
        hex
    }

    fn begin_field(&mut self, key: &'static str) {
        self.fields.push(Field { key, start: self.out.len(), end: 0 });
        self.out.push_str(key);
    }

    /// As [`Self::plain_text`], for a value that counts.
    fn keep_plain_text(&mut self, value: &(impl ESTree + ?Sized)) -> &str {
        let before = self.plain.len();
        value.serialize(&mut *self);
        let text = &self.plain.as_str()[before..];
        self.out.push_str(text);
        text
    }

    /// Writes a value and gives back its text, if it is a plain one.
    fn plain_text(&mut self, value: &(impl ESTree + ?Sized)) -> &str {
        let before = self.plain.len();
        value.serialize(&mut *self);
        &self.plain.as_str()[before..]
    }
}

impl<'t> Serializer for &'t mut CanonicalText {
    type Formatter = CompactFormatter;
    type SequenceSerializer = Items<'t>;
    type StructSerializer = Fields<'t>;

    fn include_ts_fields(&self) -> bool {
        self.is_ts
    }

    fn ranges(&self) -> bool {
        false
    }

    fn serialize_struct(self) -> Fields<'t> {
        let start = self.out.len();
        let first_field = self.fields.len();
        Fields { text: self, start, first_field, node: Node::Unknown }
    }

    fn serialize_sequence(self) -> Items<'t> {
        self.out.push('[');
        Items { text: self }
    }

    fn record_fix_path(&mut self) {}

    fn buffer_mut(&mut self) -> &mut CodeBuffer {
        &mut self.plain
    }

    fn buffer_and_formatter_mut(&mut self) -> (&mut CodeBuffer, &mut CompactFormatter) {
        (&mut self.plain, &mut self.formatter)
    }
}

pub struct Items<'t> {
    text: &'t mut CanonicalText,
}

impl SequenceSerializer for Items<'_> {
    fn serialize_element<T: ESTree + ?Sized>(&mut self, value: &T) {
        value.serialize(&mut *self.text);
    }

    fn end(self) {
        self.text.out.push(']');
    }
}

pub struct Fields<'t> {
    text: &'t mut CanonicalText,
    start: usize,
    first_field: usize,
    node: Node,
}

/// How the text of a node differs from that of the others.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Node {
    /// Not a node, or its type wasn't written yet.
    Unknown,
    Plain,
    /// Only its type counts.
    Leaf,
    Identifier,
    Literal(LiteralKind),
    Return,
    /// Without the names of its fields.
    Template,
    Unary {
        is_void: bool,
        is_zero: bool,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LiteralKind {
    BigInt,
    Boolean,
    Nullish,
    Number,
    RegExp,
    String,
}

impl Fields<'_> {
    fn begin(&mut self, node_type: &(impl ESTree + ?Sized)) {
        let before = self.text.plain.len();
        node_type.serialize(&mut *self.text);
        let CanonicalText { out, plain, .. } = &mut *self.text;
        let name = plain.as_str()[before..].trim_matches('"');
        self.node = match name {
            "Identifier" => Node::Identifier,
            "Literal" => Node::Literal(LiteralKind::Nullish),
            "ReturnStatement" => Node::Return,
            "PrivateIdentifier" | "TemplateElement" => Node::Leaf,
            "TemplateLiteral" => Node::Template,
            "UnaryExpression" => Node::Unary { is_void: false, is_zero: false },
            _ => Node::Plain,
        };
        match name {
            "Identifier" | "PrivateIdentifier" => out.push_str("$id"),
            "Literal" => {}
            _ => out.push_str(name),
        }
    }

    fn literal_field(&mut self, key: &str, value: &(impl ESTree + ?Sized), kind: LiteralKind) {
        let kind = match key {
            "value" => {
                let text = self.text.plain_text(value);
                let is_zero = text == "0";
                let kind = match text.as_bytes().first() {
                    Some(b'"') => LiteralKind::String,
                    Some(b't' | b'f') => LiteralKind::Boolean,
                    Some(b'n') | None => LiteralKind::Nullish,
                    Some(_) => LiteralKind::Number,
                };
                self.text.is_zero = is_zero;
                kind
            }
            "bigint" => LiteralKind::BigInt,
            "regex" => LiteralKind::RegExp,
            _ => kind,
        };
        self.node = Node::Literal(kind);
    }

    fn returned_field(&mut self, value: &(impl ESTree + ?Sized)) {
        self.text.out.push_str("argument");
        let before = self.text.out.len();
        let was_returned = std::mem::replace(&mut self.text.is_returned, true);
        value.serialize(&mut *self.text);
        self.text.is_returned = was_returned;
        if self.text.out.len() == before {
            self.text.out.push_str(NULLISH);
        }
    }

    fn sort(&mut self) {
        let CanonicalText { out, fields, sorted, .. } = &mut *self.text;
        let own = &mut fields[self.first_field..];
        if !own.is_sorted_by_key(|field| field.key) {
            let begin = own[0].start;
            // A field ends where the next one starts.
            let mut end = out.len();
            for field in own.iter_mut().rev() {
                field.end = end;
                end = field.start;
            }
            own.sort_unstable_by_key(|field| field.key);
            sorted.clear();
            for field in own {
                sorted.push_str(&out[field.start..field.end]);
            }
            out.truncate(begin);
            out.push_str(sorted);
        }
        fields.truncate(self.first_field);
    }
}

impl StructSerializer for Fields<'_> {
    type Config = ConfigNoFixes;
    type Formatter = CompactFormatter;

    fn serialize_field<T: ESTree + ?Sized>(&mut self, key: &'static str, value: &T) {
        match self.node {
            Node::Unknown if key == "type" => self.begin(value),
            Node::Unknown | Node::Leaf => {}
            Node::Identifier => {
                if key == "name"
                    && self.text.is_returned
                    && self.text.plain_text(value) == "\"undefined\""
                {
                    self.text.out.truncate(self.start);
                    self.text.out.push_str(NULLISH);
                }
            }
            Node::Literal(kind) => self.literal_field(key, value, kind),
            Node::Return => self.returned_field(value),
            Node::Template => value.serialize(&mut *self.text),
            Node::Plain if is_skipped(key) => {}
            Node::Plain if key == "operator" => {
                self.text.begin_field(key);
                self.text.keep_plain_text(value);
            }
            Node::Plain => {
                self.text.begin_field(key);
                value.serialize(&mut *self.text);
            }
            Node::Unary { is_zero, .. } if key == "operator" => {
                self.text.begin_field(key);
                let is_void = self.text.keep_plain_text(value) == "\"void\"";
                self.node = Node::Unary { is_void, is_zero };
            }
            Node::Unary { is_void, .. } => {
                self.text.begin_field(key);
                value.serialize(&mut *self.text);
                if key == "argument" {
                    self.node = Node::Unary { is_void, is_zero: self.text.is_zero };
                }
            }
        }
    }

    fn serialize_js_field<T: ESTree + ?Sized>(&mut self, key: &'static str, value: &T) {
        if !self.text.is_ts {
            self.serialize_field(key, value);
        }
    }

    fn serialize_ts_field<T: ESTree + ?Sized>(&mut self, key: &'static str, value: &T) {
        if self.text.is_ts {
            self.serialize_field(key, value);
        }
    }

    fn serialize_span<S: ESTreeSpan>(&mut self, _: S) {}

    fn end(mut self) {
        match self.node {
            Node::Literal(kind) => {
                self.text.is_zero &= kind == LiteralKind::Number;
                self.text.out.push_str(match kind {
                    LiteralKind::BigInt => "Literal:bigint",
                    LiteralKind::Boolean => "Literal:boolean",
                    LiteralKind::Nullish => NULLISH,
                    LiteralKind::Number => "Literal:number",
                    LiteralKind::RegExp => "Literal:regexp",
                    LiteralKind::String => "Literal:string",
                });
                return;
            }
            Node::Unary { is_void: true, is_zero: true } if self.text.is_returned => {
                self.text.fields.truncate(self.first_field);
                self.text.out.truncate(self.start);
                self.text.out.push_str(NULLISH);
            }
            Node::Plain | Node::Unary { .. } => self.sort(),
            _ => {}
        }
        self.text.is_zero = false;
    }

    fn include_ts_fields(&self) -> bool {
        self.text.is_ts
    }

    fn ranges(&self) -> bool {
        false
    }
}
