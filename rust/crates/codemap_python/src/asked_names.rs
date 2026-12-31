//! Texts that may be the name of a member: in `getattr(part, "save")`, as one that the
//! code puts together, `f"on_{event}"`, and in code that itself stands in a text. Nobody
//! knows what object the name is asked of, so each one is a row in `runtime_markers`.

use std::borrow::Cow;

use codemap_text::{Dunder, is_distinctive};
use memchr::{memchr, memchr3};
use ruff_text_size::{TextRange, TextSize};
use rustc_hash::FxHashSet;

use crate::walk::Walk;

/// Something asks for a member, or for a thing of a module, by this name.
const ASKED: &str = "asked-name";
/// The text can be the name of a member.
const TEXT: &str = "text-name";

/// Functions that take the name of a member.
const TAKES_NAME: [&str; 10] = [
    "getattr",
    "getattr_static",
    "hasattr",
    "setattr",
    "delattr",
    "attrgetter",
    "methodcaller",
    "__getattribute__",
    // `mock.patch.object(Store, "save")`
    "patch.object",
    "__dict__.get",
];

/// How far before a text the call around it can start.
const LONGEST_CALL: usize = 300;

impl Walk<'_> {
    /// `App.save` stands for `"app.core.App.save"`, and `on_*` for `f"on_{event}"`.
    pub(crate) fn note_asked_names(&mut self) {
        for found in names_in(self.source) {
            let size = |at: usize| TextSize::try_from(at).unwrap_or_default();
            let range = TextRange::new(size(found.start), size(found.end));
            self.mark_with(found.kind, range, Some(Cow::Owned(found.name)));
        }
    }
}

#[derive(Debug)]
struct Found {
    kind: &'static str,
    name: String,
    start: usize,
    end: usize,
}

fn names_in(text: &str) -> Vec<Found> {
    let has_lookup = memchr::memmem::find(text.as_bytes(), b"getattr(").is_some();
    // What `__all__` lists are names of the module.
    let listed: Vec<_> = memchr::memmem::find_iter(text.as_bytes(), b"__all__")
        .map(|at| at..text[at..].find([']', ')']).map_or(text.len(), |end| at + end))
        .collect();
    let mut found = Vec::new();
    for literal in literals(text) {
        if listed.iter().any(|list| list.contains(&literal.start)) {
            continue;
        }
        let name = match literal.shape(text) {
            Some(Shape::Whole) if literal.is_code(text) => {
                literal.names_in_code(&mut found);
                None
            }
            Some(Shape::Whole) => literal.name(text),
            Some(Shape::Parts { start, end }) => literal.parts(text, start, end, has_lookup),
            None => None,
        };
        let Literal { start, end, .. } = literal;
        found.extend(name.map(|(kind, name)| Found { kind, name, start, end }));
    }
    found
}

/// A text as it stands in the code.
struct Literal<'t> {
    /// Of its prefix.
    start: usize,
    prefix: &'t str,
    body: &'t str,
    body_start: usize,
    end: usize,
    /// With three quotes.
    is_long: bool,
}

enum Shape<'t> {
    Whole,
    /// The start and the end of a name that the code puts together.
    Parts {
        start: &'t str,
        end: &'t str,
    },
}

impl<'t> Literal<'t> {
    fn before<'s>(&self, text: &'s str) -> &'s str {
        text[..self.start].trim_ascii_end()
    }

    /// On the same line.
    fn after<'s>(&self, text: &'s str) -> &'s str {
        text[self.end..].trim_start_matches([' ', '\t'])
    }

    /// Nothing if it can't be a name.
    fn shape(&self, text: &str) -> Option<Shape<'t>> {
        let (after, body) = (self.after(text), self.body);
        let is_filled = self.prefix.contains(['f', 'F', 't', 'T']) || after.starts_with(".format(");
        if is_filled && body.contains('{') {
            return parts_around(body, '{', |rest| {
                let mut open = 0_u32;
                rest.char_indices().find_map(|(at, c)| {
                    match c {
                        '{' => open += 1,
                        '}' => open -= 1,
                        _ => {}
                    }
                    (open == 0).then_some(at + 1)
                })
            });
        }
        if after.starts_with('%') && !after.starts_with("%=") && body.contains('%') {
            return parts_around(body, '%', |rest| {
                let names = if rest.starts_with("%(") { rest.find(')')? + 1 } else { 1 };
                matches!(rest.as_bytes().get(names), Some(b's' | b'd' | b'r')).then_some(names + 1)
            });
        }
        let is_added = |rest: &str| rest.starts_with('+') && !rest.starts_with("+=");
        let has_more = (self.before(text).ends_with('+'), is_added(after));
        match has_more {
            (false, false) => Some(Shape::Whole),
            (true, true) => None,
            (is_end, _) if is_part_of_name(body) => {
                let (start, end) = if is_end { ("", body) } else { (body, "") };
                Some(Shape::Parts { start, end })
            }
            _ => None,
        }
    }

    /// The text is the whole name, or the end of a path.
    fn name(&self, text: &str) -> Option<(&'static str, String)> {
        let (path, name) = self.body.rsplit_once(['.', ':']).unwrap_or(("", self.body));
        let is_name = |name: &str| {
            is_part_of_name(name) && !name.starts_with(|first: char| first.is_ascii_digit())
        };
        if !is_name(name) || is_special(name) {
            return None;
        }
        if self.is_asked_for(text) {
            return Some((ASKED, name.to_owned()));
        }
        if path.is_empty() {
            return self.may_be_a_name(text).then(|| (TEXT, name.to_owned()));
        }
        // `"app.core.App.save"`, but not `"app.core"`.
        let class = path.rsplit(['.', ':']).next().filter(|class| is_name(class))?;
        let is_class = class.trim_start_matches('_').starts_with(|c: char| c.is_ascii_uppercase());
        is_class.then(|| (TEXT, format!("{class}.{name}")))
    }

    fn parts(
        &self,
        text: &str,
        start: &str,
        end: &str,
        has_lookup: bool,
    ) -> Option<(&'static str, String)> {
        let is_word = |part: &str| part.bytes().filter(u8::is_ascii_alphanumeric).count() > 1;
        // `f"_{handler}"`, where the rest is a name that is put together as well
        let is_private = start == "_" && end.is_empty();
        if !is_word(start) && !is_word(end) && !is_private
            || start.starts_with(|c: char| c.is_ascii_digit())
        {
            return None;
        }
        let name = format!("{start}*{end}");
        if self.is_asked_for(text) {
            return Some((ASKED, name));
        }
        // Another file may ask for `f"on_{event}"`. An end alone is too common.
        let is_start = is_word(start) && start.ends_with('_');
        (is_start || end.starts_with('_') && has_lookup).then_some((TEXT, name))
    }

    /// `core.save()` in a text that is run later. Each name once.
    fn names_in_code(&self, found: &mut Vec<Found>) {
        let bytes = self.body.as_bytes();
        let mut seen = FxHashSet::default();
        let mut at = 0;
        while at < bytes.len() {
            if !is_word_byte(bytes[at]) {
                at += 1;
                continue;
            }
            let start = at;
            while at < bytes.len() && is_word_byte(bytes[at]) {
                at += 1;
            }
            let before = self.body[..start].trim_ascii_end();
            let is_used = before.ends_with('.') || bytes.get(at) == Some(&b'(');
            let is_made = before.ends_with("def") || before.ends_with("class");
            let name = &self.body[start..at];
            if is_used
                && !is_made
                && !bytes[start].is_ascii_digit()
                && !is_special(name)
                && seen.insert(name)
            {
                let (start, end) = (self.body_start + start, self.body_start + at);
                found.push(Found { kind: ASKED, name: name.to_owned(), start, end });
            }
        }
    }

    /// Whether it is in the brackets of `getattr` or the like.
    fn is_asked_for(&self, text: &str) -> bool {
        let from = text.floor_char_boundary(self.start.saturating_sub(LONGEST_CALL));
        let before = &text[from..self.start];
        let mut open = 0_u32;
        for (at, sign) in before.bytes().enumerate().rev() {
            match sign {
                b')' | b']' | b'}' => open += 1,
                b'(' | b'[' | b'{' if open > 0 => open -= 1,
                b'(' => {
                    let called = before[..at].trim_ascii_end();
                    return TAKES_NAME.iter().any(|name| {
                        called.strip_suffix(name).is_some_and(|rest| {
                            !rest.ends_with(|c: char| c.is_alphanumeric() || c == '_')
                        })
                    });
                }
                _ => {}
            }
        }
        false
    }

    /// Not `row["save"]` and `mode == "save"`, which name something else. A word that
    /// means many things is no name as a key either.
    fn may_be_a_name(&self, text: &str) -> bool {
        let (before, after) = (self.before(text), self.after(text));
        if let Some(object) = before.strip_suffix('[')
            && after.starts_with(']')
        {
            let is_index = object.ends_with(|c: char| c.is_alphanumeric() || "_)]".contains(c));
            return !is_index || object.ends_with("__dict__");
        }
        if before.ends_with("==") || before.ends_with("!=") || after.starts_with("==") {
            return false;
        }
        let is_key = after.starts_with(':')
            || [".get(", ".pop(", ".setdefault(", "getenv("]
                .iter()
                .any(|call| before.ends_with(call));
        !is_key || is_distinctive(self.body)
    }

    /// `code = """…"""` with an import in it, `exec("save()")` and `"-c", "…"`, but no
    /// docstring.
    fn is_code(&self, text: &str) -> bool {
        if is_part_of_name(self.body) {
            return false;
        }
        let before = self.before(text);
        if self.is_long && self.body.contains("import ") {
            return before.ends_with(['=', '(', ',', '[', '{', '+', ':', '\\'])
                && !self.stands_alone(text)
                || before.ends_with("return");
        }
        before.ends_with("exec(")
            || before.ends_with("eval(")
            || before.ends_with("\"-c\",")
            || before.ends_with("'-c',")
    }

    /// It is the only thing on its line, below the head of a function or a class.
    fn stands_alone(&self, text: &str) -> bool {
        self.before(text).ends_with(':') && text[self.before(text).len()..self.start].contains('\n')
    }
}

/// The first and the last part of a text with places to fill, if all parts can be in a
/// name. `skip` says how long the place at the start of a text is.
fn parts_around(body: &str, sign: char, skip: impl Fn(&str) -> Option<usize>) -> Option<Shape<'_>> {
    let start = &body[..body.find(sign)?];
    let mut rest = &body[start.len()..];
    loop {
        rest = &rest[skip(rest)?..];
        let part = &rest[..rest.find(sign).unwrap_or(rest.len())];
        if !part.bytes().all(is_word_byte) {
            return None;
        }
        if part.len() == rest.len() {
            break;
        }
        rest = &rest[part.len()..];
    }
    start.bytes().all(is_word_byte).then_some(Shape::Parts { start, end: rest })
}

fn is_part_of_name(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(is_word_byte)
}

/// Python asks for `__len__` itself, and `impact` says so.
fn is_special(name: &str) -> bool {
    Dunder::of(name) == Some(Dunder::OfPython)
}

const fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// The texts in a file, but not those in comments.
fn literals(text: &str) -> Vec<Literal<'_>> {
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(sign) = memchr3(b'"', b'\'', b'#', &bytes[at..]).map(|sign| at + sign) {
        let quote = bytes[sign];
        if quote == b'#' {
            at = memchr(b'\n', &bytes[sign..]).map_or(bytes.len(), |end| sign + end);
            continue;
        }
        let is_long = bytes[sign..].starts_with(&[quote; 3]);
        let width = if is_long { 3 } else { 1 };
        let body_start = sign + width;
        let mut end = body_start;
        let is_closed = loop {
            match bytes.get(end) {
                None => break false,
                Some(b'\\') => end += 2,
                Some(b'\n') if !is_long => break false,
                Some(byte)
                    if *byte == quote && (!is_long || bytes[end..].starts_with(&[quote; 3])) =>
                {
                    break true;
                }
                Some(_) => end += 1,
            }
        };
        if !is_closed {
            // A mistake in the code. What follows may be fine.
            at = end.min(bytes.len());
            continue;
        }
        let letters = bytes[at..sign].iter().rev().take_while(|byte| is_word_byte(**byte)).count();
        let start = if letters <= 2 { sign - letters } else { sign };
        found.push(Literal {
            start,
            prefix: &text[start..sign],
            body: &text[body_start..end],
            body_start,
            end: end + width,
            is_long,
        });
        at = end + width;
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(text: &str) -> Vec<String> {
        names_in(text).into_iter().map(|found| format!("{} {}", found.kind, found.name)).collect()
    }

    #[test]
    fn a_text_that_may_name_a_member() {
        for (text, name) in [
            ("getattr(part, \"process_resource\", None)", "asked-name process_resource"),
            ("getattr(part(1),\n    'save')", "asked-name save"),
            ("for name in ('save', 1):", "text-name save"),
            ("attrgetter('app.save')", "asked-name save"),
            ("patch('app.core.App.save')", "text-name App.save"),
            ("mock.patch.object(App, 'save')", "asked-name save"),
            ("cls.__dict__['save']", "text-name save"),
            ("cls.handler = f\"on_{event.name}\"", "text-name on_*"),
            ("getattr(self, f'on_{name!r:>{width}}')", "asked-name on_*"),
            ("getattr(self, 'on_' + name)", "asked-name on_*"),
            ("cls.__dict__.get(f'_{event.name}')", "asked-name _*"),
            ("getattr(self, '__pydantic_schema__')", "asked-name __pydantic_schema__"),
            ("getattr(self, name + '_handler')", "asked-name *_handler"),
            ("getattr(self, 'on_%s' % name)", "asked-name on_*"),
            ("name = '{}_handler'.format(x)\ngetattr(self, name)", "text-name *_handler"),
            ("run('-c', 'import a; a._reload()')", "asked-name _reload"),
            ("CODE = \"\"\"\nimport core\ncore._reload()\n\"\"\"", "asked-name _reload"),
        ] {
            assert_eq!(named(text), [name], "{text}");
        }
    }

    #[test]
    fn a_text_that_names_something_else() {
        for text in [
            "row['save'] = 1",
            "row['process_resource']",
            "if mode == 'save': pass",
            "{'save': 1}",
            "options.get('save')",
            "# getattr(part, 'save')",
            "getattr(self, name)",
            "slug = f'_{name}'",
            "getattr(self, f'{name}')",
            "f'on_ {name}'",
            "f'{module}.on_{name}: {x}'",
            "f'{name}_handler'",
            "'please save it'",
            "'app.core'",
            "__all__ = ['save', 'on_click']",
            "__all__ += ('save',)",
            "getattr(self, '__len__')",
            "def f():\n    \"\"\"import core\n    core._reload()\n    \"\"\"",
            "CODE = \"\"\"\nimport core\ndef _reload(): pass\n\"\"\"",
        ] {
            assert_eq!(named(text), [""; 0], "{text}");
        }
    }

    #[test]
    fn a_broken_text_does_not_hide_the_next_line() {
        assert_eq!(
            named("x = 'don\ngetattr(part, 'save')\n\"\"\"ä\\ß\"\"\"\n"),
            ["asked-name save"]
        );
    }
}
