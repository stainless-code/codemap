use codemap_text::js;

use super::Part;
use crate::parse::Lang;

pub(super) struct Scripts {
    pub parts: Vec<Part>,
    pub lang: Lang,
}

/// `<script lang="ts" src="./shop">`
#[derive(Clone, Copy)]
struct Tag<'s> {
    start: usize,
    name: &'s str,
    /// Between the name and the `>`.
    rest: &'s str,
    end: usize,
}

struct Script<'s> {
    tag: Tag<'s>,
    attributes: Vec<(&'s str, &'s str)>,
    end: usize,
}

pub(super) fn top_level_scripts(source: &str) -> Scripts {
    let mut parts = Vec::new();
    let mut lang = None;
    let mut at = 0;
    while let Some((start, end)) = next_place(source, at, &['<', '{']) {
        let rest = &source[start..];
        if let Some(length) = comment(rest).or_else(|| text_in_braces(rest)) {
            at = start + length;
        } else if let Some(tag) = opening_tag(source, start) {
            if tag.name == "script" {
                let script = Script::read(source, tag);
                parts.extend(script.part(source));
                lang = lang.or_else(|| script.attribute("lang"));
                at = script.end;
            } else if tag.rest.ends_with('/') {
                at = tag.end;
            } else {
                at = element_end(source, tag.name, tag.end);
            }
        } else {
            at = end;
        }
    }
    let lang = match lang {
        Some("ts" | "typescript") => Lang::Ts,
        Some("tsx") => Lang::Tsx,
        Some("jsx") => Lang::Jsx,
        _ => Lang::Js,
    };
    Scripts { parts, lang }
}

/// Astro bundles a script only when it has no attribute but `src`.
/// <https://docs.astro.build/en/guides/client-side-scripts/#script-processing>
pub(super) fn astro_parts(source: &str) -> Vec<Part> {
    let mut parts = Vec::new();
    let mut at = 0;
    if let Some((frontmatter, end)) = astro_frontmatter(source) {
        parts.push(frontmatter);
        at = end;
    }
    while let Some((start, end)) = next_place(source, at, &['<', '{']) {
        let rest = &source[start..];
        let skipped = comment(rest).or_else(|| jsx_comment(rest)).or_else(|| text_in_braces(rest));
        if let Some(length) = skipped {
            at = start + length;
        } else if let Some(tag) = script_tag(source, start) {
            let script = Script::read(source, tag);
            if script.attributes.iter().all(|(name, _)| *name == "src") {
                parts.extend(script.part(source));
            }
            at = script.end;
        } else {
            at = start + other_tag(rest).unwrap_or(end - start);
        }
    }
    parts
}

fn astro_frontmatter(source: &str) -> Option<(Part, usize)> {
    let mut at = 0;
    loop {
        let rest = &source[at..];
        let skipped = js::spaces(rest);
        match comment(&rest[skipped..]) {
            Some(length) => at += skipped + length,
            None => {
                at += skipped;
                break;
            }
        }
    }
    let start = at + "---".len();
    let text = source[at..].strip_prefix("---")?;
    let end = text.match_indices('\n').find_map(|(line_break, _)| {
        let line = text[line_break + 1..].trim_start_matches([' ', '\t']);
        line.starts_with("---").then(|| (line_break, text.len() - line.len() + "---".len()))
    });
    let (length, end) = end.unwrap_or((text.len(), text.len()));
    Some((Part { start, text: text[..length].to_owned() }, start + end))
}

/// Where one of `starts` is next, and where the character behind it starts.
fn next_place(source: &str, from: usize, starts: &[char]) -> Option<(usize, usize)> {
    let at = from + source.get(from..)?.find(starts)?;
    Some((at, at + 1))
}

/// `<!-- … -->`
pub(super) fn comment(text: &str) -> Option<usize> {
    let inside = text.strip_prefix("<!--")?;
    Some("<!--".len() + inside.find("-->")? + "-->".len())
}

/// `{/* … */`
pub(super) fn jsx_comment(text: &str) -> Option<usize> {
    let braces = text.strip_prefix('{')?;
    let inside = braces[js::spaces(braces)..].strip_prefix("/*")?;
    let rest = &inside[inside.find("*/")? + "*/".len()..];
    Some(text.len() - rest.len())
}

/// `{'<script>'}` or `{@html "…"}`
fn text_in_braces(text: &str) -> Option<usize> {
    let braces = text.strip_prefix('{')?;
    let mut inside = &braces[js::spaces(braces)..];
    if inside.get(..5).is_some_and(|word| word.eq_ignore_ascii_case("@html")) {
        inside = &inside[5..];
        inside = &inside[js::spaces(inside)..];
    }
    let quote = inside.chars().next().filter(|c| matches!(c, '"' | '\'' | '`'))?;
    let mut is_escaped = false;
    let end = inside[1..].find(|c| {
        let is_end = c == quote && !is_escaped;
        is_escaped = c == '\\' && !is_escaped;
        is_end
    })?;
    let behind = &inside[end + 2..];
    let rest = behind[js::spaces(behind)..].strip_prefix('}')?;
    Some(text.len() - rest.len())
}

/// The bytes up to the `>` that isn't in quotes.
fn tag_rest(text: &str) -> Option<usize> {
    let mut at = 0;
    loop {
        at += text[at..].find(['"', '\'', '>'])?;
        let quote = text[at..].chars().next().filter(|c| *c != '>');
        let Some(quote) = quote else { return Some(at) };
        at += 1 + text[at + 1..].find(quote)? + 1;
    }
}

fn opening_tag(source: &str, start: usize) -> Option<Tag<'_>> {
    let inside = source[start..].strip_prefix('<')?;
    if !inside.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return None;
    }
    let is_in_name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '.' | '-');
    let length = inside.find(|c| !is_in_name(c))?;
    let (name, rest) = inside.split_at(length);
    let rest = &rest[..tag_rest(rest)?];
    Some(Tag { start, name, rest, end: start + 1 + name.len() + rest.len() + 1 })
}

/// Behind the name has to be a space, a `/` or the end of the tag.
fn ends_name(rest: &str) -> bool {
    rest.starts_with(['/', '>']) || js::spaces(rest) > 0
}

fn script_tag(source: &str, start: usize) -> Option<Tag<'_>> {
    let inside = source[start..].strip_prefix('<')?;
    let name = inside.get(.."script".len()).filter(|name| name.eq_ignore_ascii_case("script"))?;
    let rest = &inside[name.len()..];
    if !ends_name(rest) {
        return None;
    }
    let rest = &rest[..tag_rest(rest)?];
    Some(Tag { start, name, rest, end: start + 1 + name.len() + rest.len() + 1 })
}

/// Any other tag of Astro, where a quote has to end on its line.
fn other_tag(text: &str) -> Option<usize> {
    let inside = text.strip_prefix('<')?;
    if !inside.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return None;
    }
    let mut at = 2;
    loop {
        at += text[at..].find(['"', '\'', '<', '>'])?;
        let quote = match text.as_bytes()[at] {
            b'>' => return Some(at + 1),
            b'<' => return None,
            quote => quote,
        };
        let end = text[at + 1..].find([char::from(quote), '\n'])?;
        if text.as_bytes()[at + 1 + end] == b'\n' {
            return None;
        }
        at += 1 + end + 1;
    }
}

/// The end of the tag that closes this element, or where to go on without one.
fn element_end(source: &str, name: &str, from: usize) -> usize {
    let mut depth = 1;
    let mut at = from;
    while let Some((start, next)) = next_place(source, at, &['<']) {
        at = next;
        if let Some(length) = comment(&source[start..]) {
            at = start + length;
            continue;
        }
        let inside = &source[next..];
        let is_closing = inside.starts_with('/');
        let inside = &inside[usize::from(is_closing)..];
        let Some(behind) = after_name(inside, name).filter(|rest| ends_name(rest)) else {
            continue;
        };
        let Some(length) = tag_rest(behind) else { continue };
        at = source.len() - behind.len() + length + 1;
        if is_closing {
            depth -= 1;
        } else if !behind[..length].ends_with('/') {
            depth += 1;
        }
        if depth == 0 {
            return at;
        }
    }
    from
}

/// The TypeScript version uses the name as a pattern, where `.` is any character.
fn after_name<'s>(text: &'s str, name: &str) -> Option<&'s str> {
    let mut rest = text.chars();
    for expected in name.chars() {
        let found = rest.next()?;
        let is_same = if expected == '.' {
            !matches!(found, '\n' | '\r' | '\u{2028}' | '\u{2029}')
        } else {
            found.eq_ignore_ascii_case(&expected)
        };
        if !is_same {
            return None;
        }
    }
    Some(rest.as_str())
}

impl<'s> Script<'s> {
    fn read(source: &'s str, tag: Tag<'s>) -> Self {
        let end = if tag.rest.ends_with('/') {
            tag.end
        } else {
            closing_script(&source[tag.end..]).map_or(source.len(), |at| tag.end + at)
        };
        Self { tag, attributes: attributes(tag.rest), end }
    }

    /// The last one of a name counts.
    fn attribute(&self, name: &str) -> Option<&'s str> {
        self.attributes.iter().rev().find(|(other, _)| *other == name).map(|(_, value)| *value)
    }

    /// The code, or an `import` of the file that `src` names.
    fn part(&self, source: &str) -> Option<Part> {
        let Tag { start, rest, end, .. } = self.tag;
        let Some(src) = self.attribute("src") else {
            return Some(Part { start: end, text: source[end..self.end].to_owned() });
        };
        if !is_module_path(src) {
            return None;
        }
        let keyword = "import";
        let mut text = String::from(keyword);
        // A value that starts with a space or a `=` isn't found, and the path
        // stands right behind the keyword.
        if let Some(value) = src_value(rest) {
            let value = start + "<script".len() + value;
            super::blank(&source[start + keyword.len()..value - 1], &mut text);
        }
        text.push('"');
        text.push_str(src);
        text.push('"');
        Some(Part { start, text })
    }
}

fn closing_script(text: &str) -> Option<usize> {
    let closing = "</script";
    text.match_indices('<').map(|(at, _)| at).find(|&at| {
        text.as_bytes()
            .get(at..at + closing.len())
            .is_some_and(|found| found.eq_ignore_ascii_case(closing.as_bytes()))
    })
}

fn is_module_path(src: &str) -> bool {
    let scheme = src.split_once(':').is_some_and(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .bytes()
                .all(|byte| byte.is_ascii_alphabetic() || matches!(byte, b'+' | b'.' | b'-'))
    });
    !src.is_empty()
        && !src.starts_with('/')
        && !scheme
        && !src.contains(['"', '\'', '{', '\\', '\n'])
}

/// `name`, `name=value`, `name="value"`
fn attributes(rest: &str) -> Vec<(&str, &str)> {
    let is_in_name = |c: char| !js::is_space(c) && !matches!(c, '"' | '\'' | '=' | '<' | '>' | '/');
    let mut found = Vec::new();
    let mut left = rest;
    while let Some(start) = left.find(is_in_name) {
        left = &left[start..];
        let (name, behind) = left.split_at(left.find(|c| !is_in_name(c)).unwrap_or(left.len()));
        let (value, next) = attribute_value(behind).unwrap_or(("", behind));
        found.push((name, value));
        left = next;
    }
    found
}

fn attribute_value(behind: &str) -> Option<(&str, &str)> {
    let value = behind[js::spaces(behind)..].strip_prefix('=')?;
    let value = &value[js::spaces(value)..];
    if let Some(quote) = value.chars().next().filter(|c| matches!(c, '"' | '\'')) {
        return value[1..].split_once(quote);
    }
    let is_end = |c: char| js::is_space(c) || matches!(c, '"' | '\'' | '>');
    let length = value.find(is_end).unwrap_or(value.len());
    (length > 0).then(|| value.split_at(length))
}

/// Where the value of `src` starts, behind its quote.
fn src_value(rest: &str) -> Option<usize> {
    rest.char_indices()
        .filter(|(_, c)| !js::is_space(*c) && !matches!(c, '"' | '\'' | '='))
        .map(|(at, _)| at)
        .find(|&at| {
            let before = rest[..at].strip_suffix(['"', '\'']).unwrap_or(&rest[..at]);
            js::trim_end(before)
                .strip_suffix('=')
                .and_then(|before| js::trim_end(before).strip_suffix("src"))
                .is_some_and(|before| before.ends_with(js::is_space))
        })
}
