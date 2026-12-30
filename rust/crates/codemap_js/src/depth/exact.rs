//! The same count, for a file where the quick one is too high. It knows
//! comments and texts from code, and it sees where a statement ends without a
//! `;`. If it can't tell for sure, it gives up: too low a count would end the
//! whole process.

use memchr::memmem;

use super::{CLOSES, KINDS, OPENS, SEPARATES, TOKENS, TOKENS_PER_BRACKET, WORD};
use crate::parse::Lang;

/// Words that go on after a `}`. With any other one, something new begins.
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
/// Words after which a `/` starts a regular expression.
const BEFORE_VALUE: [&str; 12] = [
    "case",
    "default",
    "delete",
    "do",
    "else",
    "extends",
    "in",
    "instanceof",
    "return",
    "throw",
    "typeof",
    "void",
];
/// They can also be the name of a variable.
const PERHAPS_BEFORE_VALUE: [&str; 3] = ["await", "of", "yield"];

/// What is between two brackets that are still open.
struct Level {
    /// The tokens that are open where it begins.
    start: usize,
    /// The `${` of a template, whose text goes on behind the `}`.
    is_in_template: bool,
}

/// What came last, for the meaning of a `/`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Last {
    /// It divides.
    Value,
    /// It starts a regular expression.
    Operator,
    /// `)`, `}`, `++` and the like can be the end of both.
    Either,
    /// Behind it, `in` is only a name.
    Dot,
}

struct Count<'a> {
    text: &'a [u8],
    at: usize,
    around: Vec<Level>,
    open: usize,
    most: usize,
    last: Last,
}

/// Nothing if nobody can tell.
pub(super) fn most_open_tokens(source: &str, lang: Lang) -> Option<usize> {
    // In JSX, `it's` is a text without quotes around it.
    let may_have_jsx = !lang.is_ts() || lang.has_jsx();
    let mut count = Count {
        text: source.as_bytes(),
        at: 0,
        around: Vec::new(),
        open: 0,
        most: 0,
        last: Last::Operator,
    };
    while let Some(&byte) = count.text.get(count.at) {
        let rest = &count.text[count.at..];
        match byte {
            b'/' if rest.starts_with(b"//") => count.skip_line(),
            b'/' if rest.starts_with(b"/*") => {
                count.at += 2 + memmem::find(&rest[2..], b"*/")? + 2;
            }
            b'/' => count.slash()?,
            b'\'' | b'"' => {
                count.quote(byte);
                count.add(1, Last::Value);
            }
            b'`' => {
                count.add(1, Last::Value);
                count.at += 1;
                count.template()?;
            }
            b'<' if rest.starts_with(b"<!--") || may_have_jsx && count.last != Last::Value => {
                return None;
            }
            b'-' if rest.starts_with(b"-->") => return None,
            _ => count.token(byte)?,
        }
    }
    Some(count.most.max(count.open))
}

impl Count<'_> {
    fn add(&mut self, tokens: usize, last: Last) {
        self.open += tokens;
        self.last = last;
    }

    fn token(&mut self, byte: u8) -> Option<()> {
        let kind = KINDS[usize::from(byte)];
        if kind == WORD {
            let word = self.word();
            let last = if self.last == Last::Dot {
                Last::Value
            } else if is_among(&BEFORE_VALUE, word) {
                Last::Operator
            } else if is_among(&PERHAPS_BEFORE_VALUE, word) {
                Last::Either
            } else {
                Last::Value
            };
            self.at += word.len();
            self.add(1, last);
            return Some(());
        }
        self.at += 1;
        if kind & OPENS != 0 {
            self.enter(false);
        } else if kind & CLOSES != 0 {
            return self.close(byte);
        } else if kind & SEPARATES != 0 {
            self.end_part();
            self.last = Last::Operator;
        } else if kind != 0 {
            // `a++ / b`, `a! / b`, `a<b> / c`
            let last = match byte {
                b'+' | b'-' | b'!' | b'>' => Last::Either,
                b'.' => Last::Dot,
                _ => Last::Operator,
            };
            self.add(usize::from(kind & TOKENS), last);
        }
        Some(())
    }

    fn enter(&mut self, is_in_template: bool) {
        self.add(usize::from(TOKENS_PER_BRACKET), Last::Operator);
        self.around.push(Level { start: self.open, is_in_template });
    }

    /// All between these brackets is closed, and something new begins.
    fn end_part(&mut self) {
        self.most = self.most.max(self.open);
        self.open = self.around.last().map_or(0, |level| level.start);
    }

    fn close(&mut self, byte: u8) -> Option<()> {
        self.end_part();
        self.last = if byte == b']' { Last::Value } else { Last::Either };
        let level = self.around.pop();
        if byte != b'}' {
            return Some(());
        }
        if level.is_some_and(|level| level.is_in_template) {
            return self.template();
        }
        self.skip_spaces();
        let next = self.word();
        // Others than ASCII can also be a space.
        if next.first().is_some_and(u8::is_ascii) && !is_among(&GOES_ON, next) {
            self.end_part();
        }
        Some(())
    }

    fn word(&self) -> &[u8] {
        let rest = &self.text[self.at..];
        let end = rest.iter().position(|&byte| KINDS[usize::from(byte)] != WORD);
        &rest[..end.unwrap_or(rest.len())]
    }

    fn skip_spaces(&mut self) {
        while self.text.get(self.at).is_some_and(u8::is_ascii_whitespace) {
            self.at += 1;
        }
    }

    fn skip_line(&mut self) {
        let rest = &self.text[self.at..];
        let ends = memchr::memchr3_iter(b'\n', b'\r', LINE_BREAKS[0][0], rest);
        let mut ends =
            ends.filter(|&at| rest[at] != LINE_BREAKS[0][0] || is_line_break(&rest[at..]));
        self.at += ends.next().unwrap_or(rest.len());
    }

    /// To the end of the text, or of the line if it has no end there.
    fn quote(&mut self, quote: u8) {
        self.at += 1;
        while let Some(&byte) = self.text.get(self.at) {
            match byte {
                b'\\' if self.text[self.at + 1..].starts_with(b"\r\n") => self.at += 2,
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

    /// To the end of the text of a template, or into its next `${`.
    fn template(&mut self) -> Option<()> {
        loop {
            match self.text.get(self.at)? {
                b'\\' => self.at += 1,
                b'`' => {
                    self.at += 1;
                    self.last = Last::Value;
                    return Some(());
                }
                b'$' if self.text.get(self.at + 1) == Some(&b'{') => {
                    self.at += 2;
                    self.enter(true);
                    return Some(());
                }
                _ => {}
            }
            self.at += 1;
        }
    }

    /// A division, or a regular expression.
    fn slash(&mut self) -> Option<()> {
        let end = if self.last == Last::Value { None } else { self.end_of_pattern() };
        let pattern = end.map_or(&b""[..], |end| &self.text[self.at + 1..end]);
        let is_known = self.last == Last::Operator;
        let has_two_meanings = |byte: &u8| matches!(byte, b'\'' | b'"' | b'`' | b'/' | b'*');
        let has_line_break = LINE_BREAKS.iter().any(|end| memmem::find(pattern, end).is_some());
        if has_line_break || !is_known && pattern.iter().any(has_two_meanings) {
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
}

fn is_among(words: &[&str], word: &[u8]) -> bool {
    words.iter().any(|known| known.as_bytes() == word)
}

/// U+2028 and U+2029 end a line, too.
const LINE_BREAKS: [&[u8]; 2] = ["\u{2028}".as_bytes(), "\u{2029}".as_bytes()];

fn is_line_break(text: &[u8]) -> bool {
    LINE_BREAKS.iter().any(|line_break| text.starts_with(line_break))
}

#[cfg(test)]
mod tests {
    use super::most_open_tokens;
    use crate::parse::Lang;

    fn count(source: &str) -> Option<usize> {
        most_open_tokens(source, Lang::Ts)
    }

    #[test]
    fn many_declarations_are_not_deep() {
        for part in [
            "export function add(a: string) {\n  return a + 1\n}\n",
            "interface Shop { name: string }\n",
            "// it's a comment with (((\n/* and `another` one */\n",
            "class A { run() {} walk() {} }\n",
            "const text = `a ${ { b: 1 } } c` + 'it\\'s';\n",
            "a = b / c / d; e = /['\"`(]/.test(f) ? g.in / 2 : h++ / 3;\n",
        ] {
            let most = count(&part.repeat(1000)).unwrap();
            assert!(most < 60, "{most} in {part}");
        }
        let text = format!("export const text = `{}`", "many words ".repeat(1000));
        assert_eq!(count(&text), Some(5));
    }

    /// Too low a count would end the process.
    #[test]
    fn counts_each_level() {
        const DEPTH: usize = 1000;
        for (part, rest) in [
            ("(", ""),
            ("if (a) {} else ", ""),
            ("if (a) {}\u{a0}else ", ""),
            ("if (a) {} /**/ else ", ""),
            ("a ? `b ${c} export` : ", ""),
            ("a ? {} : ", ""),
            ("typeof ", ""),
            ("a => ", ""),
            ("a = ", ""),
            ("f`${", "}`"),
            // Not a comment, a string or a pattern up to the end of the line.
            ("// \u{2028} !", ""),
            ("'a\\\r\nb' + (", ""),
            ("a.in / 1 + (", ""),
            ("of / 1 + (", ""),
        ] {
            let source = part.repeat(DEPTH) + "1" + &rest.repeat(DEPTH);
            let most = count(&source);
            assert!(most.is_some_and(|most| most >= DEPTH), "{most:?} in {part}");
        }
    }

    #[test]
    fn gives_up_if_it_cannot_tell() {
        // A pattern after an `if`, or a division and a text?
        assert_eq!(count("if (a) /'/.test(b)"), None);
        assert_eq!(count("<!-- it's"), None);
        assert_eq!(count("`${a} without an end"), None);
        assert_eq!(most_open_tokens("a = <b>it's</b>", Lang::Tsx), None);
    }
}
