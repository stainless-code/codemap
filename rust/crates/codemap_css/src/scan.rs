//! Reads the plain text of a stylesheet, for what the parser doesn't tell.

use codemap_text::{count, js};
use rustc_hash::FxHashMap;

pub(crate) struct LineStarts(Vec<usize>);

impl LineStarts {
    pub(crate) fn of(source: &str) -> Self {
        let bytes = source.as_bytes();
        let mut starts = vec![0];
        for (at, byte) in bytes.iter().enumerate() {
            let is_break = match byte {
                b'\r' => bytes.get(at + 1) != Some(&b'\n'),
                b'\n' | b'\x0c' => true,
                _ => false,
            };
            if is_break {
                starts.push(at + 1);
            }
        }
        Self(starts)
    }

    pub(crate) fn line_at(&self, offset: usize) -> u32 {
        count(self.0.partition_point(|start| *start <= offset))
    }

    /// The place of a column that counts UTF-16 units from 1.
    pub(crate) fn offset(&self, source: &str, line: usize, column: u32) -> Option<usize> {
        let start = *self.0.get(line)?;
        let mut left = column - 1;
        for (at, c) in source[start..].char_indices() {
            if left == 0 {
                return Some(start + at);
            }
            left = left.saturating_sub(count(c.len_utf16()));
        }
        (left == 0).then_some(source.len())
    }
}

pub(crate) fn split_lines(source: &str) -> Vec<&str> {
    let starts = LineStarts::of(source).0;
    let ends = starts[1..].iter().copied().map(Some).chain([None]);
    starts
        .iter()
        .zip(ends)
        .map(|(start, end)| match end {
            None => &source[*start..],
            Some(end) => {
                let line = &source[*start..end - 1];
                match source.as_bytes()[end - 1] {
                    b'\n' => line.strip_suffix('\r').unwrap_or(line),
                    _ => line,
                }
            }
        })
        .collect()
}

#[derive(Clone, Copy)]
enum Mode {
    Code,
    Comment,
    Url,
    Text(char),
}

/// Every offset stays what it was: a blank is as long as what it replaces.
pub(crate) fn blank_comments_strings_and_urls(source: &str) -> String {
    let mut clean = String::with_capacity(source.len());
    let blank = |clean: &mut String, c: char| (0..c.len_utf8()).for_each(|_| clean.push(' '));
    let mut mode = Mode::Code;
    let mut chars = source.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        let next = chars.peek().map(|(_, next)| *next);
        let is_break = matches!(c, '\r' | '\n' | '\x0c');
        let is_next_break = matches!(next, Some('\r' | '\n' | '\x0c'));
        match mode {
            Mode::Code => {
                if c == '/' && next == Some('*') {
                    chars.next();
                    clean.push_str("  ");
                    mode = Mode::Comment;
                    continue;
                }
                clean.push(c);
                if c == '"' || c == '\'' {
                    mode = Mode::Text(c);
                } else if c == '\\' && next.is_some() && !is_next_break {
                    let (_, escaped) = chars.next().expect("it was there");
                    (0..escaped.len_utf8()).for_each(|_| clean.push('\\'));
                } else if c == '(' && opens_unquoted_url(source, at) {
                    mode = Mode::Url;
                }
            }
            _ if is_break => {
                clean.push(c);
                if matches!(mode, Mode::Text(_)) {
                    mode = Mode::Code;
                }
            }
            Mode::Comment => {
                blank(&mut clean, c);
                if c == '*' && next == Some('/') {
                    chars.next();
                    clean.push(' ');
                    mode = Mode::Code;
                }
            }
            Mode::Url => {
                if c == ')' {
                    clean.push(c);
                    mode = Mode::Code;
                    continue;
                }
                blank(&mut clean, c);
                if c == '\\' && next.is_some() && !is_next_break {
                    let (_, escaped) = chars.next().expect("it was there");
                    blank(&mut clean, escaped);
                }
            }
            Mode::Text(quote) => {
                if c == '\\' {
                    clean.push(' ');
                    let Some((_, escaped)) = chars.next() else {
                        continue;
                    };
                    if is_next_break {
                        clean.push(escaped);
                        if escaped == '\r' && chars.peek().is_some_and(|(_, c)| *c == '\n') {
                            chars.next();
                            clean.push('\n');
                        }
                    } else {
                        blank(&mut clean, escaped);
                    }
                } else if c == quote {
                    clean.push(c);
                    mode = Mode::Code;
                } else {
                    blank(&mut clean, c);
                }
            }
        }
    }
    clean
}

/// How many brackets are open at once. In CSS, a `]` doesn't end a `(`.
pub(crate) fn depth_of(source: &str) -> usize {
    let mut closers = Vec::new();
    let mut deepest = 0;
    for byte in source.bytes() {
        match byte {
            b'(' => closers.push(b')'),
            b'[' => closers.push(b']'),
            b'{' => closers.push(b'}'),
            _ if closers.last() == Some(&byte) => {
                closers.pop();
            }
            _ => {}
        }
        deepest = deepest.max(closers.len());
    }
    deepest
}

fn opens_unquoted_url(source: &str, parenthesis: usize) -> bool {
    let bytes = source.as_bytes();
    let Some(start) = parenthesis.checked_sub(3) else {
        return false;
    };
    if !bytes[start..parenthesis].eq_ignore_ascii_case(b"url") {
        return false;
    }
    let is_longer_name =
        start > 0 && (js::is_word(bytes[start - 1]) || matches!(bytes[start - 1], b'\\' | b'-'));
    let rest = &source[parenthesis + 1..];
    let is_quoted = matches!(rest.as_bytes().get(js::spaces(rest)), Some(b'"' | b'\''));
    !is_longer_name && !is_quoted
}

/// Where a custom property is declared.
pub(crate) struct Declaration<'a> {
    pub(crate) line: u32,
    /// As it stands there, up to the end or a `!`.
    pub(crate) value: &'a str,
    pub(crate) is_taken: bool,
}

pub(crate) type Declarations<'a> = FxHashMap<&'a str, Vec<Declaration<'a>>>;

/// By name, in the order of the file.
pub(crate) fn declarations<'a>(
    source: &'a str,
    clean: &str,
    lines: &LineStarts,
) -> Declarations<'a> {
    let bytes = clean.as_bytes();
    let is_name = |byte: u8| js::is_word(byte) || byte == b'-';
    let mut found = Declarations::default();
    let (mut braces, mut parentheses) = (0u32, 0u32);
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'{' => braces += 1,
            b'}' => braces = braces.saturating_sub(1),
            b'(' => parentheses += 1,
            b')' => parentheses = parentheses.saturating_sub(1),
            b'-' if bytes.get(at + 1) == Some(&b'-') => {
                let end = at + bytes[at..].iter().take_while(|byte| is_name(**byte)).count();
                let is_start = at == 0 || !is_name(bytes[at - 1]);
                let rest = &clean[end..];
                let colon = end + js::spaces(rest);
                let is_declared = clean[colon..].starts_with(':');
                if end > at + 2 && is_declared && is_start && braces > 0 && parentheses == 0 {
                    let start = colon + 1;
                    let value = &source[start..start + value_length(&clean[start..])];
                    let declaration =
                        Declaration { line: lines.line_at(at), value, is_taken: false };
                    found.entry(&source[at..end]).or_default().push(declaration);
                }
                at = end;
                continue;
            }
            _ => {}
        }
        at += 1;
    }
    found
}

fn value_length(clean: &str) -> usize {
    let mut open = 0u32;
    let end = clean.bytes().position(|byte| match byte {
        b'(' | b'[' | b'{' => {
            open += 1;
            false
        }
        b')' | b']' | b'}' if open > 0 => {
            open -= 1;
            false
        }
        b';' | b'!' | b')' | b']' | b'}' => open == 0,
        _ => false,
    });
    end.unwrap_or(clean.len())
}

/// On one line and without comments.
pub(crate) fn on_one_line(value: &str) -> String {
    let mut line = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    let mut quote = None;
    while let Some(c) = chars.next() {
        let is_comment = quote.is_none() && c == '/' && chars.peek() == Some(&'*');
        if is_comment {
            chars.next();
            let mut before = ' ';
            chars.by_ref().find(|c| std::mem::replace(&mut before, *c) == '*' && *c == '/');
        }
        if is_comment || quote.is_none() && c.is_ascii_whitespace() {
            if !line.is_empty() && !line.ends_with(' ') {
                line.push(' ');
            }
            continue;
        }
        line.push(c);
        match (quote, c) {
            (_, '\\') => line.extend(chars.next()),
            (Some(open), _) if open == c => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            _ => {}
        }
    }
    line.truncate(line.trim_ascii_end().len());
    line
}

pub(crate) struct ImportName<'a> {
    pub(crate) statement: usize,
    /// Of the name, without its quote.
    pub(crate) start: usize,
    pub(crate) escaped: &'a str,
    pub(crate) is_quoted: bool,
}

pub(crate) fn import_names<'a>(source: &'a str, clean: &str) -> Vec<ImportName<'a>> {
    const KEYWORD: &[u8] = b"@import";
    let bytes = clean.as_bytes();
    let has = |at: usize, word: &[u8]| {
        bytes.get(at..at + word.len()).is_some_and(|found| found.eq_ignore_ascii_case(word))
    };
    let mut names = Vec::new();
    let mut from = 0;
    while let Some(found) = clean[from..].find('@') {
        let statement = from + found;
        from = statement + 1;
        if !has(statement, KEYWORD) {
            continue;
        }
        let mut open = statement + KEYWORD.len();
        open += js::spaces(&clean[open..]);
        let is_url = has(open, b"url(");
        if is_url {
            open += 4;
        }
        from = open;
        open += js::spaces(&source[open..]);
        let quote = match source.as_bytes().get(open) {
            Some(b'"') => Some('"'),
            Some(b'\'') => Some('\''),
            _ => None,
        };
        if quote.is_none() && !is_url {
            continue;
        }
        let start = if quote.is_some() { open + 1 } else { open };
        let Some(end) = clean[start..].find(quote.unwrap_or(')')) else {
            continue;
        };
        let end = start + end;
        if js::trim(&clean[start..end]).is_empty() {
            let escaped = js::trim_end(&source[start..end]);
            names.push(ImportName { statement, start, escaped, is_quoted: quote.is_some() });
        }
    }
    names
}

/// The parser gives the name of an import unescaped, the text does not.
pub(crate) fn unescape(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            plain.push(c);
            continue;
        }
        let mut code = 0;
        let mut digits = 0;
        while digits < 6
            && let Some(digit) = chars.peek().and_then(|c| c.to_digit(16))
        {
            code = code * 16 + digit;
            digits += 1;
            chars.next();
        }
        if digits > 0 {
            let char = char::from_u32(code).filter(|c| *c != '\0');
            plain.push(char.unwrap_or('\u{fffd}'));
            match chars.peek() {
                Some('\r') => {
                    chars.next();
                    chars.next_if_eq(&'\n');
                }
                Some(' ' | '\t' | '\n' | '\x0c') => {
                    chars.next();
                }
                _ => {}
            }
            continue;
        }
        match chars.next() {
            Some('\r') => {
                chars.next_if_eq(&'\n');
            }
            Some('\n' | '\x0c') => {}
            Some(other) => plain.push(other),
            None => plain.push('\\'),
        }
    }
    plain
}
