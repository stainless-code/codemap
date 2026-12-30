//! Turns a pattern into a regular expression, as picomatch does it with the
//! options `dot` and `posix`.

/// `.` of JavaScript.
const ANY: &str = r"[^\n\r\x{2028}\x{2029}]*";
const NAME: &str = "[^/]*";

pub(crate) fn to_regex(pattern: &str) -> String {
    let chars: Vec<char> = pattern.chars().collect();
    let is_plain = !pattern.starts_with(['*', '!'])
        && !pattern.contains(['/', '(', ')', '[', ']', '{', '}', '"']);
    let mut reader = Reader {
        chars: &chars,
        at: 0,
        open: Vec::new(),
        last: Last::Start,
        is_plain,
        is_quoted: false,
    };
    reader.read()
}

/// What stands before the current place.
#[derive(Clone, Copy, PartialEq)]
enum Last {
    Start,
    Slash,
    /// The start of a group, or of one of its alternatives.
    Open,
    /// Something that a `+` after it repeats.
    Closed,
    Star,
    Text,
}

struct Reader<'a> {
    chars: &'a [char],
    at: usize,
    /// The groups around the current place, by the character that ends them.
    open: Vec<char>,
    last: Last,
    is_plain: bool,
    is_quoted: bool,
}

impl Reader<'_> {
    fn peek(&self, ahead: usize) -> Option<char> {
        self.chars.get(self.at + ahead).copied()
    }

    /// Up to the end of the group, or of the pattern.
    fn read(&mut self) -> String {
        let mut out = String::new();
        while let Some(c) = self.peek(0) {
            if !self.is_quoted && self.open.last() == Some(&c) {
                break;
            }
            self.at += 1;
            let (text, last) = self.next(c);
            out.push_str(&text);
            self.last = last;
        }
        out
    }

    fn next(&mut self, c: char) -> (String, Last) {
        if c == '"' {
            self.is_quoted = !self.is_quoted;
            return (String::new(), self.last);
        }
        if self.is_quoted {
            return (escape(c), Last::Text);
        }
        if let Some(found) = self.extended_group(c) {
            return found;
        }
        match c {
            '\\' => self.escaped(),
            '*' => self.stars(),
            '?' => ("[^/]".to_owned(), Last::Text),
            '[' => self.class(),
            '{' => self.braces(),
            '(' => match self.group(')') {
                Some(inner) => (format!("(?:{inner})"), Last::Closed),
                None => (escape(c), Last::Text),
            },
            '|' if !self.is_plain => ("|".to_owned(), Last::Open),
            ',' if self.open.last() == Some(&'}') => ("|".to_owned(), Last::Open),
            '+' if self.last == Last::Closed
                || (self.open.contains(&')') && self.last != Last::Open) =>
            {
                ("+".to_owned(), Last::Text)
            }
            '/' => self.slash(),
            _ => (escape(c), Last::Text),
        }
    }

    fn escaped(&mut self) -> (String, Last) {
        match self.peek(0) {
            Some('/') => (String::new(), self.last),
            Some(c) => {
                self.at += 1;
                (escape(c), Last::Text)
            }
            None => (escape('\\'), Last::Text),
        }
    }

    fn slash(&mut self) -> (String, Last) {
        let is_globstar = self.peek(0) == Some('*') && self.peek(1) == Some('*');
        if !is_globstar || self.last == Last::Start {
            return ("/".to_owned(), Last::Slash);
        }
        match self.peek(2) {
            None => {
                self.at += 2;
                (self.everything_below(), Last::Star)
            }
            Some('/') => {
                self.skip_globstars();
                if self.peek(0).is_none() && self.chars[self.at - 1] == '*' {
                    return (self.everything_below(), Last::Star);
                }
                (format!("/(?:{ANY}/)?"), Last::Slash)
            }
            Some(_) => ("/".to_owned(), Last::Slash),
        }
    }

    /// `src/**` also takes a file `src`, but `*/**` takes no file `src`.
    fn everything_below(&self) -> String {
        if self.last == Last::Star { format!("/{ANY}") } else { format!("(?:/{ANY})?") }
    }

    /// `**/**/` means the same as `**/`.
    fn skip_globstars(&mut self) {
        while self.peek(0) == Some('*')
            && self.peek(1) == Some('*')
            && matches!(self.peek(2), None | Some('/'))
        {
            self.at += if self.peek(2).is_none() { 2 } else { 3 };
        }
    }

    fn stars(&mut self) -> (String, Last) {
        let mut count = 1;
        while self.peek(0) == Some('*') && self.peek(1) != Some('(') {
            self.at += 1;
            count += 1;
        }
        let next = self.peek(0);
        let is_at_start = matches!(self.last, Last::Start | Last::Slash | Last::Open);
        if count == 2 && is_at_start {
            match next {
                Some('/') if self.last == Last::Start => {
                    self.at += 1;
                    self.skip_globstars();
                    if self.peek(0).is_none() && self.chars[self.at - 1] == '*' {
                        return (ANY.to_owned(), Last::Star);
                    }
                    return (format!("(?:{ANY}/|/)?"), Last::Slash);
                }
                None | Some('/') => return (ANY.to_owned(), Last::Star),
                Some(c) if self.open.last() == Some(&c) || "|,".contains(c) => {
                    return (ANY.to_owned(), Last::Star);
                }
                Some(_) => {}
            }
        }
        let is_whole_name = matches!(self.last, Last::Start | Last::Slash)
            && next.is_none_or(|c| c == '/' || self.open.last() == Some(&c));
        (if is_whole_name { "[^/]+" } else { NAME }.to_owned(), Last::Star)
    }

    /// `@(a|b)`, `?(a)`, `*(a)`, `+(a)` and `!(a)`.
    fn extended_group(&mut self, c: char) -> Option<(String, Last)> {
        let is_group = self.peek(0) == Some('(')
            && "@?*+!".contains(c)
            && (c == '!' || self.peek(1) != Some('?'));
        if !is_group {
            return None;
        }
        let start = self.at;
        self.at += 1;
        let Some(inner) = self.group(')') else {
            self.at = start;
            return None;
        };
        let text = match c {
            '@' => format!("(?:{inner})"),
            '!' => {
                let body: String = self.chars[start + 1..self.at - 1].iter().collect();
                self.negated(&inner, &body)
            }
            _ => format!("(?:{inner}){c}"),
        };
        Some((text, Last::Closed))
    }

    /// Without something behind it, the group must not match all of the rest.
    /// Otherwise the rest must not even start with it.
    fn negated(&self, inner: &str, body: &str) -> String {
        let rest: String = self.chars[self.at..].iter().collect();
        let any = if body.contains('/') { ANY } else { NAME };
        let is_ending = rest
            .strip_prefix('.')
            .is_some_and(|ending| !ending.is_empty() && !ending.contains(['\\', '/', '.']));
        let after = if body.contains('*') && is_ending {
            to_regex(&rest)
        } else if any == ANY || rest.chars().all(|c| c == ')') {
            "$".to_owned()
        } else {
            String::new()
        };
        format!("(?!(?:{inner}){after}){any}")
    }

    /// What is inside of a group that ends with `end`. Without an end, nothing
    /// is read.
    fn group(&mut self, end: char) -> Option<String> {
        let (at, last) = (self.at, self.last);
        self.open.push(end);
        self.last = Last::Open;
        let inner = self.read();
        self.open.pop();
        if self.peek(0) == Some(end) {
            self.at += 1;
            Some(inner)
        } else {
            self.at = at;
            self.last = last;
            None
        }
    }

    fn braces(&mut self) -> (String, Last) {
        let start = self.at;
        let Some(inner) = self.group('}') else {
            return (escape('{'), Last::Text);
        };
        let body: String = self.chars[start..self.at - 1].iter().collect();
        if has_comma_outside_of_groups(&body) {
            (format!("(?:{inner})"), Last::Closed)
        } else if body.contains("..") {
            let mut ends: Vec<&str> = body.split("..").collect();
            ends.sort_unstable();
            let items: Vec<char> = ends.join("-").chars().collect();
            let class = class_of(&items)
                .unwrap_or_else(|| ends.iter().flat_map(|end| end.chars()).map(escape).collect());
            (class, Last::Closed)
        } else {
            (format!(r"\{{{inner}\}}"), Last::Closed)
        }
    }

    fn class(&mut self) -> (String, Last) {
        let rest = &self.chars[self.at..];
        let is_negated = matches!(rest.first(), Some('!' | '^'));
        let start = usize::from(is_negated);
        // A `]` right at the start belongs to the class.
        let end = rest.iter().skip(start + 1).position(|c| *c == ']').map(|end| end + start + 1);
        let end = match (end, rest.get(start)) {
            (Some(end), Some('[')) if rest[start..end].contains(&':') => {
                end_after_names(rest, start).unwrap_or(end)
            }
            (Some(end), _) => end,
            (None, _) => return (escape('['), Last::Text),
        };
        self.at += end + 1;
        let mut items: Vec<char> = rest[start..end].to_vec();
        if is_negated {
            if !items.contains(&'/') {
                items.push('/');
            }
            let class = class_of(&items).unwrap_or_else(never);
            return (class.replacen('[', "[^", 1), Last::Closed);
        }
        let class = class_of(&items).unwrap_or_else(never);
        if items.iter().any(|c| r"-*+?.^${}(|)[]".contains(*c)) {
            return (class, Last::Closed);
        }
        // Both readings count: `app/[id]` is a folder of Next.js.
        let text: String = items.into_iter().map(escape).collect();
        (format!(r"(?:\[{text}\]|{class})"), Last::Closed)
    }
}

fn never() -> String {
    r"[^\s\S]".to_owned()
}

fn has_comma_outside_of_groups(body: &str) -> bool {
    let mut depth = 0_i32;
    let mut is_escaped = false;
    body.chars().any(|c| {
        if is_escaped {
            is_escaped = false;
            return false;
        }
        match c {
            '\\' => is_escaped = true,
            '{' | '(' => depth += 1,
            '}' | ')' => depth -= 1,
            _ => {}
        }
        c == ',' && depth == 0
    })
}

/// The end of a class that starts with `[:alpha:]`.
fn end_after_names(rest: &[char], start: usize) -> Option<usize> {
    let mut at = start;
    while rest.get(at) == Some(&'[') && rest.get(at + 1) == Some(&':') {
        at = at + 2 + rest[at + 2..].iter().position(|c| *c == ']')? + 1;
    }
    Some(at + rest[at..].iter().position(|c| *c == ']')?)
}

const NAMED: [(&str, &str); 13] = [
    ("alnum", "a-zA-Z0-9"),
    ("alpha", "a-zA-Z"),
    ("ascii", r"\x00-\x7F"),
    ("blank", r" \t"),
    ("cntrl", r"\x00-\x1F\x7F"),
    ("digit", "0-9"),
    ("graph", r"\x21-\x7E"),
    ("lower", "a-z"),
    ("print", r"\x20-\x7E"),
    ("space", r" \t\r\n\x0b\x0c"),
    ("upper", "A-Z"),
    ("word", "A-Za-z0-9_"),
    ("xdigit", "A-Fa-f0-9"),
];

/// Nothing if a range goes backwards, for example in `[z-a]`.
fn class_of(items: &[char]) -> Option<String> {
    let mut class = "[".to_owned();
    let mut at = 0;
    while let Some(&c) = items.get(at) {
        if let Some((text, length)) = named(&items[at..]) {
            class.push_str(text);
            at += length;
            continue;
        }
        let (from, next) = if c == '\\' { (*items.get(at + 1)?, at + 2) } else { (c, at + 1) };
        class.push_str(&escape(from));
        at = next;
        if items.get(at) == Some(&'-')
            && let Some(&to) = items.get(at + 1)
        {
            if to < from {
                return None;
            }
            class.push('-');
            class.push_str(&escape(to));
            at += 2;
        }
    }
    class.push(']');
    Some(class)
}

fn named(items: &[char]) -> Option<(&'static str, usize)> {
    NAMED.iter().find_map(|(name, text)| {
        let written: Vec<char> = format!("[:{name}:]").chars().collect();
        items.starts_with(&written).then_some((*text, written.len()))
    })
}

fn escape(c: char) -> String {
    if c.is_ascii_punctuation() && c != '_' { format!("\\{c}") } else { c.to_string() }
}
