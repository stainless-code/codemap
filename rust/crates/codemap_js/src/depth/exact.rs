//! The same count, for a file where the quick one is too high. It knows
//! comments, texts and JSX from code, and it sees where a statement ends without
//! a `;`. If it can't tell for sure, it gives up: too low a count would end the
//! whole process.

use codemap_text::js;
use memchr::{memchr, memchr2, memchr2_iter, memmem};

use super::{CLOSES, KINDS, OPENS, SEPARATES, TOKENS, TOKENS_PER_BRACKET, WORD};
use crate::parse::Lang;

/// Words that go on after a value or a `}`. With any other one on a new line,
/// something new begins.
const GOES_ON: [&str; 15] = [
    "as",
    "assert",
    "catch",
    "else",
    "extends",
    "finally",
    "from",
    "implements",
    "in",
    "instanceof",
    "is",
    "of",
    "satisfies",
    "while",
    "with",
];
/// Something has to follow them.
const KEYWORDS: [&str; 28] = [
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "export",
    "extends",
    "finally",
    "function",
    "import",
    "in",
    "instanceof",
    "new",
    "return",
    "switch",
    "throw",
    "try",
    "typeof",
    "var",
    "void",
    "yield",
];
/// They can also be the name of something.
const PERHAPS_KEYWORDS: [&str; 34] = [
    "abstract",
    "accessor",
    "as",
    "assert",
    "asserts",
    "async",
    "await",
    "declare",
    "defer",
    "get",
    "global",
    "implements",
    "infer",
    "interface",
    "is",
    "keyof",
    "let",
    "module",
    "namespace",
    "of",
    "out",
    "override",
    "package",
    "private",
    "protected",
    "public",
    "readonly",
    "satisfies",
    "set",
    "source",
    "static",
    "type",
    "unique",
    "using",
];
/// Before the `(` of a condition. A statement follows the `)`.
const HEADS: [&str; 4] = ["for", "if", "while", "with"];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    /// Between brackets.
    Code,
    /// Between the brackets after one of [`HEADS`].
    Head,
    /// Behind a `<`, which may have no `>`.
    Angle,
    /// The text of a template.
    Template,
    /// `<a b={c}`
    Tag,
    /// Between `<a>` and `</a>`.
    Children,
}

struct Level {
    part: Part,
    /// The tokens that are open where it begins.
    start: usize,
}

/// What came last.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Last {
    /// The end of an expression. A `/` divides, and a new line can end it.
    Value,
    Operator,
    /// `}`, after a block or an object.
    Closed,
    /// `>`, after a type or as an operator.
    Angle,
    /// Behind it, `in` is only a name.
    Dot,
    Head,
    /// It can be a value, or go on.
    Unknown,
}

struct Count<'a> {
    source: &'a str,
    text: &'a [u8],
    at: usize,
    has_jsx: bool,
    around: Vec<Level>,
    open: usize,
    most: usize,
    last: Last,
    /// Whether a line ended since then.
    is_new_line: bool,
}

/// Nothing if nobody can tell.
pub(super) fn most_open_tokens(source: &str, lang: Lang) -> Option<usize> {
    let mut count = Count {
        source,
        text: source.as_bytes(),
        at: 0,
        // A `.js` file may have JSX in it.
        has_jsx: !lang.is_ts() || lang.has_jsx(),
        around: Vec::new(),
        open: 0,
        most: 0,
        last: Last::Operator,
        is_new_line: false,
    };
    if source.starts_with("#!") {
        count.skip_line();
    }
    while count.at < source.len() {
        match count.around.last().map(|level| level.part) {
            None | Some(Part::Code | Part::Head | Part::Angle) => count.code()?,
            Some(Part::Template) => count.template()?,
            Some(Part::Tag) => count.tag()?,
            Some(Part::Children) => count.children()?,
        }
    }
    Some(count.most.max(count.open))
}

impl Count<'_> {
    fn rest(&self) -> &[u8] {
        &self.text[self.at..]
    }

    fn add(&mut self, tokens: u8, last: Last) {
        self.open += usize::from(tokens);
        self.last = last;
        self.is_new_line = false;
    }

    fn enter(&mut self, part: Part, tokens: u8) {
        self.add(tokens, Last::Operator);
        self.around.push(Level { part, start: self.open });
    }

    /// Everything in this level is closed, and something new begins.
    fn end_part(&mut self) {
        self.most = self.most.max(self.open);
        self.open = self.around.last().map_or(0, |level| level.start);
    }

    fn end_statement(&mut self) {
        self.leave_angles();
        self.end_part();
    }

    fn leave_angles(&mut self) {
        while self.around.last().is_some_and(|level| level.part == Part::Angle) {
            self.leave();
        }
    }

    /// `f()()()` is one level deeper with each pair, so the tokens of the bracket
    /// stay. Only what is beside each other in JSX isn't.
    fn leave(&mut self) -> Option<Part> {
        self.end_part();
        let left = self.around.pop();
        if self.around.last().is_some_and(|level| matches!(level.part, Part::Tag | Part::Children))
        {
            self.end_part();
        }
        left.map(|level| level.part)
    }

    fn code(&mut self) -> Option<()> {
        let rest = self.rest();
        let byte = rest[0];
        let kind = KINDS[usize::from(byte)];
        match byte {
            b'\n' | b'\r' => {
                self.is_new_line = true;
                self.at += 1;
            }
            _ if kind == WORD => self.word(),
            0x80.. => {
                let c = self.source[self.at..].chars().next()?;
                if c.is_alphanumeric() {
                    self.word();
                    return Some(());
                }
                self.at += c.len_utf8();
                if is_line_end(c) {
                    self.is_new_line = true;
                } else if !js::is_space(c) {
                    self.add(1, Last::Unknown);
                }
            }
            b'/' if rest.starts_with(b"//") => self.skip_line(),
            b'/' if rest.starts_with(b"/*") => self.skip_comment()?,
            b'/' => self.slash()?,
            b'\'' | b'"' => {
                self.skip_string(byte);
                self.add(1, Last::Value);
            }
            b'`' => {
                self.at += 1;
                self.enter(Part::Template, 1);
            }
            // In a script, they start a comment.
            b'<' if rest.starts_with(b"<!--") => return None,
            b'-' if rest.starts_with(b"-->") => return None,
            // Behind a type, `<` on a new line begins an element.
            b'<' if self.has_jsx && (self.last != Last::Value || self.is_new_line) => {
                return self.element();
            }
            b'<' => {
                self.at += 1;
                self.enter(Part::Angle, TOKENS_PER_BRACKET);
            }
            // Nothing goes on with a decorator.
            b'@' if self.last == Last::Closed || self.last == Last::Value && self.is_new_line => {
                self.at += 1;
                self.end_statement();
                self.add(1, Last::Operator);
            }
            _ if kind & OPENS != 0 => {
                self.at += 1;
                let part = if self.last == Last::Head { Part::Head } else { Part::Code };
                self.enter(part, TOKENS_PER_BRACKET);
            }
            _ if kind & CLOSES != 0 => {
                self.at += 1;
                self.leave_angles();
                let part = self.leave();
                self.last = match byte {
                    b'}' => Last::Closed,
                    b')' if part == Some(Part::Head) => Last::Operator,
                    _ => Last::Value,
                };
                self.is_new_line = false;
            }
            _ if kind & SEPARATES != 0 => {
                self.at += 1;
                if byte == b';' {
                    self.end_statement();
                } else {
                    self.end_part();
                }
                self.last = Last::Operator;
            }
            _ => self.operator(kind & TOKENS),
        }
        Some(())
    }

    fn operator(&mut self, tokens: u8) {
        let (length, last) = match self.rest() {
            // `a++` stays a value, and `++` before one doesn't.
            [b'+', b'+', ..] | [b'-', b'-', ..] => (2, self.last),
            [b'.', b'.', b'.', ..] => (3, Last::Operator),
            [b'.' | b'#', ..] => (1, Last::Dot),
            [b'=', b'>', ..] => (2, Last::Operator),
            [b'>', ..] => {
                if self.around.last().is_some_and(|level| level.part == Part::Angle) {
                    self.leave();
                }
                (1, Last::Angle)
            }
            // `a! / b`
            [b'!', next, ..] if self.last != Last::Operator && *next != b'=' => (1, Last::Unknown),
            // Spaces have no tokens.
            _ if tokens == 0 => {
                self.at += 1;
                return;
            }
            _ => (1, Last::Operator),
        };
        self.at += length;
        self.add(tokens, last);
    }

    fn word(&mut self) {
        let start = self.at;
        for c in self.source[start..].chars() {
            if !c.is_alphanumeric() && !matches!(c, '_' | '$') {
                break;
            }
            self.at += c.len_utf8();
        }
        let word = &self.source[start..self.at];
        if self.begins_anew(word) {
            self.end_statement();
        }
        let is = |words: &[&str]| words.contains(&word);
        let last = match self.last {
            Last::Dot => Last::Value,
            Last::Head if word == "await" => Last::Head,
            _ if is(&HEADS) => Last::Head,
            _ if is(&KEYWORDS) => Last::Operator,
            _ if is(&PERHAPS_KEYWORDS) => Last::Unknown,
            _ => Last::Value,
        };
        self.add(1, last);
    }

    /// Whether the statement before this word has ended, or the member of a class.
    fn begins_anew(&self, word: &str) -> bool {
        match self.last {
            Last::Closed => !GOES_ON.contains(&word),
            // `@a` can be on the line before its class.
            Last::Value => self.is_new_line && word != "class" && !GOES_ON.contains(&word),
            // `<A>` can be on the line before its value.
            Last::Angle => self.is_new_line && matches!(word, "const" | "export" | "var"),
            Last::Operator | Last::Dot | Last::Head | Last::Unknown => false,
        }
    }

    fn skip_line(&mut self) {
        let ends = self.source[self.at..].char_indices().find(|&(_, c)| is_line_end(c));
        self.at = ends.map_or(self.text.len(), |(at, _)| self.at + at);
    }

    fn skip_comment(&mut self) -> Option<()> {
        let end = 2 + memmem::find(&self.rest()[2..], b"*/")? + 2;
        self.is_new_line |= self.source[self.at..self.at + end].contains(is_line_end);
        self.at += end;
        Some(())
    }

    /// To the end of the text, or of the line if it has no end there.
    fn skip_string(&mut self, quote: u8) {
        self.at += 1;
        while let Some(&byte) = self.text.get(self.at) {
            match byte {
                b'\\' if self.rest()[1..].starts_with(b"\r\n") => self.at += 2,
                b'\\' => self.at += 1,
                b'\n' | b'\r' => return,
                _ => {}
            }
            self.at += 1;
            if byte == quote {
                return;
            }
        }
    }

    /// To the end of a template, or into its next `${`.
    fn template(&mut self) -> Option<()> {
        loop {
            match self.rest() {
                [b'\\', ..] => self.at += 2,
                [b'`', ..] => {
                    self.at += 1;
                    self.leave();
                    self.last = Last::Value;
                    return Some(());
                }
                [b'$', b'{', ..] => {
                    self.at += 2;
                    self.end_part();
                    self.enter(Part::Code, TOKENS_PER_BRACKET);
                    return Some(());
                }
                [_, ..] => self.at += 1,
                [] => return None,
            }
        }
    }

    /// A division, or a regular expression.
    fn slash(&mut self) -> Option<()> {
        let end = if self.last == Last::Value { None } else { self.end_of_pattern() };
        let pattern = end.map_or("", |end| &self.source[self.at + 1..end]);
        let is_known = self.last == Last::Operator;
        // Then it makes a difference which one it is.
        let has_two_meanings = |c: char| matches!(c, '\'' | '"' | '`' | '/' | '*' | '<');
        if pattern.contains(is_line_end) || !is_known && pattern.contains(has_two_meanings) {
            return None;
        }
        match end {
            Some(end) if is_known => {
                self.at = end + 1;
                self.add(1, Last::Value);
            }
            // If it is a pattern, its signs count like code, which is too many.
            _ => {
                self.at += 1;
                self.add(1, Last::Operator);
            }
        }
        Some(())
    }

    /// The `/` at the end of a regular expression, on the same line.
    fn end_of_pattern(&self) -> Option<usize> {
        let mut is_in_class = false;
        let mut at = self.at + 1;
        loop {
            match self.text.get(at)? {
                b'\n' | b'\r' => return None,
                b'\\' => at += 1,
                b'[' => is_in_class = true,
                b']' => is_in_class = false,
                b'/' if !is_in_class => return Some(at),
                _ => {}
            }
            at += 1;
        }
    }

    /// At the `<` of JSX, or of something that looks like it.
    fn element(&mut self) -> Option<()> {
        // `if (a) {} <b/>`, or `{} < b`?
        if !matches!(self.last, Last::Operator) {
            return None;
        }
        self.at += 1;
        if self.rest().starts_with(b">") {
            self.at += 1;
            self.enter(Part::Children, TOKENS_PER_BRACKET + 2);
            return Some(());
        }
        let is_in_name = |byte: &u8| js::is_word(*byte) || b"$.:-".contains(byte);
        let name = self.rest().iter().take_while(|byte| is_in_name(byte)).count();
        let after = self.rest()[name..].trim_ascii_start();
        // `<T,>(a: T) => a` and `<T extends A>(a: T) => a`
        let is_type = after.starts_with(b"extends") || matches!(after, [b',' | b'=' | b'<', ..]);
        if name == 0 || is_type {
            return None;
        }
        self.at += name;
        self.enter(Part::Tag, TOKENS_PER_BRACKET + 2);
        Some(())
    }

    /// Behind the name of an element, up to the `>` or into the next `{`.
    fn tag(&mut self) -> Option<()> {
        match self.rest() {
            [b'{', ..] => {
                self.at += 1;
                // With the name and the `=` before it.
                self.enter(Part::Code, TOKENS_PER_BRACKET + 2);
            }
            [b'/', b'>', ..] => {
                self.at += 2;
                self.leave();
                self.last = Last::Value;
            }
            [b'/', b'/', ..] => self.skip_line(),
            [b'/', b'*', ..] => self.skip_comment()?,
            [b'>', ..] => {
                self.at += 1;
                self.around.last_mut()?.part = Part::Children;
            }
            [quote @ (b'\'' | b'"'), text @ ..] => self.at += 2 + memchr(*quote, text)?,
            [b'<', ..] => {
                self.last = Last::Operator;
                self.element()?;
            }
            [b'(' | b')' | b'}' | b'[' | b']' | b'`', ..] => return None,
            _ => self.at += 1,
        }
        Some(())
    }

    /// Up to the closing tag, or into the next `{` or element.
    fn children(&mut self) -> Option<()> {
        self.at += memchr2(b'<', b'{', self.rest())?;
        match self.rest() {
            [b'{', ..] => {
                self.at += 1;
                self.enter(Part::Code, TOKENS_PER_BRACKET);
            }
            [b'<', b'/', name @ ..] => {
                let end = memchr2_iter(b'>', b'/', name).next()?;
                if name[end] == b'/' {
                    return None;
                }
                self.at += 2 + end + 1;
                self.leave();
                self.last = Last::Value;
            }
            _ => {
                self.last = Last::Operator;
                self.element()?;
            }
        }
        Some(())
    }
}

fn is_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

#[cfg(test)]
mod tests {
    use super::most_open_tokens;
    use crate::parse::Lang;

    const DEPTH: usize = 1000;

    fn count(source: &str) -> Option<usize> {
        most_open_tokens(source, Lang::Tsx)
    }

    /// What looks deep and isn't.
    #[test]
    fn what_ends_is_not_open() {
        for part in [
            "export function add(a: string) {\n  return a + 1\n}\n",
            "interface Shop { name: string }\n",
            "class A { run() {} walk() {} }\n",
            "const a = b\n",
            "if (a) b.c(d)[e]\n",
            "export declare function a<T>(b: T): Array<T>\n",
            "@a() export class B { @c d = 1\n @e() f }\n",
            "// it's a comment with (((\n/* and `another` one */\n",
            "const text = `a ${ { b: 1 } } c (((` + 'it\\'s (((';\n",
            "a = b / c / d; e = /['\"`(]/.test(f) ? g.in / 2 : h++ / 3;\n",
            "a = (b) / 2\nif (c) /'/.test(d)\n",
        ] {
            let most = count(&part.repeat(DEPTH)).unwrap();
            assert!(most < 60, "{most} in {part}");
        }
        for element in ["<p>((( it's {b} `text</p>\n", "<B.C d='}' e={<f />} {...g} />"] {
            let most = count(&format!("a = <div>{}</div>", element.repeat(DEPTH))).unwrap();
            assert!(most < 60, "{most} in {element}");
        }
        assert_eq!(count(&format!("export const a = `{}`", "((( ".repeat(DEPTH))), Some(5));
    }

    /// Too low a count would end the process.
    #[test]
    fn what_goes_on_is_open() {
        for (part, rest) in [
            ("(", ""),
            ("f`${", "}`"),
            ("<a b={", "} />"),
            ("<a>", "</a>"),
            ("a ? {} : ", ""),
            ("a ? <b>{c}</b> : ", ""),
            ("a ? `b ${c} export` : ", ""),
            ("a => ", ""),
            // Spaces, comments and new lines
            ("typeof\n", ""),
            ("typeof\u{a0}", ""),
            ("typeof\u{2028}", ""),
            ("if (a)\n", ""),
            ("for await (a of b)\n", ""),
            ("if (a) {}\nelse ", ""),
            ("if (a) {}\u{a0}else ", ""),
            ("if (a) {} /**/ else ", ""),
            ("if (a) b\nelse ", ""),
            ("a\nas b ? ", ""),
            ("class extends @a\n", ""),
            ("a<b, ", ""),
            ("a<b, c>?.d", ""),
            ("keyof\n", ""),
            // Not a comment, a string or a pattern up to the end of the line
            ("// \u{2028} !", ""),
            ("'a\\\r\nb' + (", ""),
            ("a.in / 1 + (", ""),
            ("of / 1 + (", ""),
            ("a++ / 1 + (", ""),
            ("a.if(b) / 1 + (", ""),
        ] {
            let source = part.repeat(DEPTH) + "1" + &rest.repeat(DEPTH);
            let most = count(&source);
            assert!(most.is_some_and(|most| most >= DEPTH), "{most:?} in {part}");
        }
    }

    #[test]
    fn gives_up_if_it_cannot_tell() {
        for source in [
            "a = {} /'/.test(b)",
            "if (a) {} <b>it's</b>",
            "a = <T,>(b: T) => 'c'",
            "a = <b>it's",
            "a\n<!-- it's",
            "type A = a\n<b>it's</b>",
        ] {
            assert_eq!(count(source), None, "{source}");
        }
    }
}
