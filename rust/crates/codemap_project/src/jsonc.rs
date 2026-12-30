//! JSON with comments, edited in place: only the part that changes gets
//! another text, and removing it again gives back every byte.

use codemap_text::js;
use serde_json::{Map, Value};

use crate::Refusal;

/// The parser needs stack for each level.
const MAX_DEPTH: usize = 200;

#[derive(Clone, Copy, Debug)]
pub enum Key<'a> {
    Name(&'a str),
    Place(usize),
}

pub fn parse(text: &str) -> Result<Value, Refusal> {
    Ok(Node::read(text)?.value())
}

pub fn member(text: &str, path: &[&str]) -> Result<Option<Value>, Refusal> {
    let mut value = parse(text)?;
    for name in path {
        match value.get_mut(name) {
            Some(inner) => value = inner.take(),
            None => return Ok(None),
        }
    }
    Ok(Some(value))
}

pub fn set_member(text: &str, path: &[&str], value: &Value) -> Result<String, Refusal> {
    let root = Node::read(text)?;
    let keys: Vec<Key> = path.iter().map(|name| Key::Name(name)).collect();
    let (container, depth) = locate(text, &root, &keys)?;
    if let Some(place) = container.place_of(keys[depth]) {
        let item = &container.items[place];
        let is_own_line = space_before(text, item.start).contains('\n');
        let lead = if is_own_line { new_line_like(text, item.start) } else { String::new() };
        let (start, end) = (item.node.start, item.node.end);
        return Ok(format!("{}{}{}", &text[..start], render(text, value, &lead), &text[end..]));
    }
    let nested = path[depth + 1..].iter().rev().fold(value.clone(), |inner, name| {
        Value::Object(Map::from_iter([((*name).to_owned(), inner)]))
    });
    Ok(insert(text, container, Some(path[depth]), &nested))
}

/// Adds a value at the end of a list.
pub fn add_item(text: &str, path: &[&str], value: &Value) -> Result<String, Refusal> {
    let root = Node::read(text)?;
    let mut keys: Vec<Key> = path.iter().map(|name| Key::Name(name)).collect();
    keys.push(Key::Place(usize::MAX));
    let (container, depth) = locate(text, &root, &keys)?;
    if depth < path.len() {
        let reason = format!("no list \"{}\"", path.join("."));
        return Err(invalid(text, container.start, &reason));
    }
    Ok(insert(text, container, None, value))
}

pub fn remove(text: &str, path: &[Key]) -> Result<String, Refusal> {
    let root = Node::read(text)?;
    let (container, depth) = locate(text, &root, path)?;
    let Some(place) = container.place_of(path[depth]) else { return Ok(text.to_owned()) };
    let item = &container.items[place];
    let space = space_before(text, item.start);
    let start = item.start - space.len();
    let end = item.node.end;
    let after = skip_trivia(text, end);
    if text[after..].starts_with(',') {
        return Ok(format!("{}{}", &text[..start], &text[after + 1..]));
    }
    if let Some(previous) = place.checked_sub(1).map(|before| &container.items[before]) {
        let comma = skip_trivia(text, previous.node.end);
        return Ok(format!("{}{}{}", &text[..comma], &text[comma + 1..start], &text[end..]));
    }
    let is_alone = !space.is_empty() && after == container.close;
    Ok(format!("{}{}", &text[..start], &text[if is_alone { after } else { end }..]))
}

struct Node {
    start: usize,
    end: usize,
    kind: Kind,
}

enum Kind {
    Plain(Value),
    Container(Container),
}

struct Container {
    is_object: bool,
    start: usize,
    /// Where its closing bracket is.
    close: usize,
    items: Vec<Item>,
}

struct Item {
    /// Empty in a list.
    key: String,
    start: usize,
    node: Node,
}

impl Container {
    fn place_of(&self, key: Key) -> Option<usize> {
        match key {
            Key::Name(name) => self.items.iter().rposition(|item| item.key == name),
            Key::Place(place) => (place < self.items.len()).then_some(place),
        }
    }
}

impl Node {
    fn read(text: &str) -> Result<Self, Refusal> {
        let node = Self::read_at(text, skip_trivia(text, 0), 0)?;
        let rest = skip_trivia(text, node.end);
        if rest == text.len() { Ok(node) } else { Err(invalid(text, rest, "expected the end")) }
    }

    fn read_at(text: &str, start: usize, depth: usize) -> Result<Self, Refusal> {
        let first = text[start..].chars().next();
        if matches!(first, Some('{' | '[')) {
            if depth == MAX_DEPTH {
                return Err(invalid(text, start, "nested too deeply"));
            }
            let container = Container::read(text, start, depth)?;
            let end = container.close + 1;
            return Ok(Self { start, end, kind: Kind::Container(container) });
        }
        let end = if first == Some('"') {
            end_of_string(text, start)?
        } else {
            let is_part = |c: char| matches!(c, '-' | '+' | '.' | '_') || c.is_ascii_alphanumeric();
            let rest = &text[start..];
            start + rest.find(|c| !is_part(c)).unwrap_or(rest.len())
        };
        match serde_json::from_str(&text[start..end]) {
            Ok(value) => Ok(Self { start, end, kind: Kind::Plain(value) }),
            Err(_) => Err(invalid(text, start, "expected a value")),
        }
    }

    fn value(self) -> Value {
        match self.kind {
            Kind::Plain(value) => value,
            Kind::Container(Container { is_object: true, items, .. }) => {
                Value::Object(items.into_iter().map(|item| (item.key, item.node.value())).collect())
            }
            Kind::Container(Container { items, .. }) => {
                Value::Array(items.into_iter().map(|item| item.node.value()).collect())
            }
        }
    }
}

impl Container {
    fn read(text: &str, start: usize, depth: usize) -> Result<Self, Refusal> {
        let is_object = text[start..].starts_with('{');
        let closer = if is_object { '}' } else { ']' };
        let mut items = Vec::new();
        let mut at = skip_trivia(text, start + 1);
        while !text[at..].starts_with(closer) {
            let first = at;
            let mut key = String::new();
            if is_object {
                let end = end_of_string(text, at)?;
                key = serde_json::from_str(&text[at..end])
                    .map_err(|_| invalid(text, first, "expected a string"))?;
                let colon = skip_trivia(text, end);
                if !text[colon..].starts_with(':') {
                    return Err(invalid(text, colon, "expected ':'"));
                }
                at = skip_trivia(text, colon + 1);
            }
            let node = Node::read_at(text, at, depth + 1)?;
            at = skip_trivia(text, node.end);
            items.push(Item { key, start: first, node });
            if text[at..].starts_with(',') {
                at = skip_trivia(text, at + 1);
            } else if !text[at..].starts_with(closer) {
                return Err(invalid(text, at, &format!("expected ',' or '{closer}'")));
            }
        }
        Ok(Self { is_object, start, close: at, items })
    }
}

fn invalid(text: &str, at: usize, what: &str) -> Refusal {
    let offset = js::utf16_len(&text[..at]);
    Refusal(format!("invalid JSON at offset {offset}: {what}"))
}

fn end_of_string(text: &str, start: usize) -> Result<usize, Refusal> {
    let mut chars = text[start..].char_indices();
    let mut is_escaped = matches!(chars.next(), Some((_, '"')));
    if is_escaped {
        is_escaped = false;
        for (at, c) in chars {
            match c {
                '\n' => break,
                _ if is_escaped => is_escaped = false,
                '\\' => is_escaped = true,
                '"' => return Ok(start + at + 1),
                _ => {}
            }
        }
    }
    Err(invalid(text, start, "expected a string"))
}

/// Spaces and comments.
fn skip_trivia(text: &str, start: usize) -> usize {
    let mut at = start;
    loop {
        let rest = &text[at..];
        let spaces = rest.find(|c| !js::is_space(c)).unwrap_or(rest.len());
        let comment = length_of_comment(&rest[spaces..], true);
        at += spaces + comment;
        if comment == 0 {
            return at;
        }
    }
}

/// 0 where no comment begins.
fn length_of_comment(text: &str, may_be_a_line: bool) -> usize {
    if let Some(comment) = text.strip_prefix("/*") {
        comment.find("*/").map_or(0, |end| end + 4)
    } else if may_be_a_line && text.starts_with("//") {
        text.find(['\r', '\n']).unwrap_or(text.len())
    } else {
        0
    }
}

/// Follows the path as far as it exists: the last container, and the depth of
/// the key that belongs into it.
fn locate<'a>(text: &str, root: &'a Node, path: &[Key]) -> Result<(&'a Container, usize), Refusal> {
    let mut node = root;
    let mut depth = 0;
    loop {
        let (wants_object, what) = match path[depth] {
            Key::Name(_) => (true, "expected an object"),
            Key::Place(_) => (false, "expected a list"),
        };
        let container = match &node.kind {
            Kind::Container(container) if container.is_object == wants_object => container,
            _ => return Err(invalid(text, node.start, what)),
        };
        match container.place_of(path[depth]) {
            Some(place) if depth + 1 < path.len() => node = &container.items[place].node,
            _ => return Ok((container, depth)),
        }
        depth += 1;
    }
}

fn is_blank(c: char) -> bool {
    matches!(c, ' ' | '\t')
}

fn indent_unit(text: &str) -> &str {
    text.match_indices('\n')
        .find_map(|(at, _)| {
            let line = &text[at + 1..];
            let indent = &line[..line.find(|c| !is_blank(c))?];
            let is_item = line[indent.len()..].starts_with(['"', '[', '{']);
            (is_item && !indent.is_empty()).then_some(indent)
        })
        .unwrap_or("  ")
}

fn new_line_like(text: &str, at: usize) -> String {
    let line = &text[text[..at].rfind('\n').map_or(0, |end| end + 1)..];
    let indent = &line[..line.find(|c| !is_blank(c)).unwrap_or(line.len())];
    format!("{}{indent}", if text.contains("\r\n") { "\r\n" } else { "\n" })
}

fn space_before(text: &str, at: usize) -> &str {
    &text[js::trim_end(&text[..at]).len()..at]
}

fn render(text: &str, value: &Value, lead: &str) -> String {
    if !lead.contains('\n') {
        return js::stringify(value);
    }
    pretty(value, indent_unit(text)).replace('\n', lead)
}

/// `JSON.stringify(value, null, indent)`
pub fn pretty(value: &impl serde::Serialize, indent: &str) -> String {
    let mut bytes = Vec::new();
    let format = serde_json::ser::PrettyFormatter::with_indent(indent.as_bytes());
    let mut serializer = serde_json::Serializer::with_formatter(&mut bytes, format);
    value.serialize(&mut serializer).expect("plain values");
    String::from_utf8(bytes).expect("JSON is text")
}

fn insert(text: &str, container: &Container, name: Option<&str>, value: &Value) -> String {
    let label = name.map_or_default(|name| format!("{}: ", Value::from(name)));
    let Some(last) = container.items.last() else {
        let at = container.start + 1;
        let is_bare = container.close == at;
        let after = if is_bare { new_line_like(text, container.start) } else { String::new() };
        let lead = if is_bare { format!("{after}{}", indent_unit(text)) } else { String::new() };
        let value = render(text, value, &lead);
        return format!("{}{lead}{label}{value}{after}{}", &text[..at], &text[at..]);
    };
    let space = space_before(text, last.start);
    let lead = if space.contains('\n') { space } else { " " };
    let added = format!("{lead}{label}{}", render(text, value, lead));
    let end = last.node.end;
    let comma = skip_trivia(text, end);
    if text[comma..].starts_with(',') {
        let at = after_comments(text, comma + 1, lead != " ");
        return format!("{}{added},{}", &text[..at], &text[at..]);
    }
    let at = after_comments(text, end, lead != " ");
    format!("{},{}{added}{}", &text[..end], &text[end..at], &text[at..])
}

/// Behind the comments on the same line.
fn after_comments(text: &str, start: usize, may_be_a_line: bool) -> usize {
    let mut at = start;
    loop {
        let rest = &text[at..];
        let blanks = rest.find(|c| !is_blank(c)).unwrap_or(rest.len());
        match length_of_comment(&rest[blanks..], may_be_a_line) {
            0 => return at,
            comment => at += blanks + comment,
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const PATH: [&str; 2] = ["mcpServers", "codemap"];

    fn entry() -> Value {
        json!({ "command": "npx", "args": ["codemap", "mcp"] })
    }

    fn added(text: &str) -> String {
        set_member(text, &PATH, &entry()).unwrap()
    }

    #[test]
    fn reads_comments_and_trailing_commas() {
        for (text, value) in [
            (
                r#"{"a": [1, "x", {"b": null}], "c": true}"#,
                json!({"a": [1, "x", {"b": null}], "c": true}),
            ),
            ("\u{feff}// top\n{ /* in */ \"a\": \"//no\", }\n", json!({"a": "//no"})),
            (r#"{"a": 1, "a": 2}"#, json!({"a": 2})),
            ("[\n  1,\n]", json!([1])),
            ("12", json!(12)),
        ] {
            assert_eq!(parse(text).unwrap(), value, "{text}");
        }
    }

    #[test]
    fn refuses_what_is_no_json() {
        for text in
            ["", "{", r#"{"a"}"#, r#"{"a": }"#, r#"{"a": 1} x"#, "{a: 1}", r#"{"a": 01}"#, "/*"]
        {
            assert!(parse(text).is_err(), "{text}");
        }
        assert!(parse(&"[".repeat(100_000)).is_err());
        assert_eq!(
            parse("{\"\u{1f44d}\": x}").unwrap_err().0,
            "invalid JSON at offset 7: expected a value"
        );
    }

    #[test]
    fn adds_in_the_style_of_the_file() {
        for (text, path, value, expected) in [
            (
                "{\r\n\t\"m\": {\r\n\t\t\"own\": {\"url\": \"u\"}\r\n\t}\r\n}\r\n",
                &["m", "c"][..],
                json!({"d": ["e"]}),
                "{\r\n\t\"m\": {\r\n\t\t\"own\": {\"url\": \"u\"},\r\n\t\t\"c\": {\r\n\t\t\t\"d\": [\r\n\t\t\t\t\"e\"\r\n\t\t\t]\r\n\t\t}\r\n\t}\r\n}\r\n",
            ),
            (
                "{\n  \"a\": 1\n}\n",
                &["m", "c"],
                json!(2),
                "{\n  \"a\": 1,\n  \"m\": {\n    \"c\": 2\n  }\n}\n",
            ),
            (
                "{\n  \"a\": 1, // mine\n  \"b\": 2\n}",
                &["a"],
                json!(3),
                "{\n  \"a\": 3, // mine\n  \"b\": 2\n}",
            ),
            (
                "{\r\n  \"a\": 1\r\n}",
                &["a"],
                json!({"b": 2}),
                "{\r\n  \"a\": {\r\n    \"b\": 2\r\n  }\r\n}",
            ),
            ("{\n  \"a\": 1 // one\n}", &["b"], json!(2), "{\n  \"a\": 1, // one\n  \"b\": 2\n}"),
        ] {
            assert_eq!(set_member(text, path, &value).unwrap(), expected, "{text}");
        }
        for text in [r#"{"mcpServers": []}"#, r#"{"mcpServers": null}"#, "[]"] {
            assert!(set_member(text, &PATH, &json!(1)).is_err(), "{text}");
        }
    }

    #[test]
    fn removing_gives_back_every_byte() {
        for text in [
            r#"{"mcpServers": {"own": {}}}"#,
            r#"{ "mcpServers": { "own": {} } }"#,
            "{\n  \"mcpServers\": {\n    \"own\": {}\n  }\n}\n",
            "{\r\n\t\"mcpServers\": {\r\n\t\t\"own\": {}\r\n\t},\r\n\t\"b\": 1\r\n}",
            "{\n  \"mcpServers\": {\n    \"own\": {}, // note\n  },\n}\n",
            "{\n  \"mcpServers\": {\n    \"own\": {} // note\n  }\n}\n",
            "{\n  \"mcpServers\": {\n    \"own\": {} /* a */ /* b */\n    // end\n  }\n}\n",
            "{\"mcpServers\": {\"own\": {} // note\n}}",
            "{\n  \"mcpServers\": {}\n}\n",
            r#"{"mcpServers":{}}"#,
            "{\"mcpServers\":{\n}}",
            "{\n  \"mcpServers\": {\n    // none yet\n  }\n}\n",
            "\u{feff}{\n    \"mcpServers\": {\n        \"own\": [1,2,\n 3]\n    }\n}",
        ] {
            let added = added(text);
            assert_eq!(member(&added, &PATH).unwrap(), Some(entry()), "{added}");
            let path = PATH.map(Key::Name);
            assert_eq!(remove(&added, &path).unwrap(), text);
        }
        for text in ["{}", "{\n  \"a\": 1\n}\n", r#"{"a":1}"#, "{\n}\n", "{ // note\n}"] {
            assert_eq!(remove(&added(text), &[Key::Name("mcpServers")]).unwrap(), text);
        }
    }

    #[test]
    fn removes_an_item_with_its_comma() {
        let text = "{\n  \"a\": 1,\n  \"b\": 2,\n  \"c\": 3\n}";
        assert_eq!(remove(text, &[Key::Name("a")]).unwrap(), "{\n  \"b\": 2,\n  \"c\": 3\n}");
        assert_eq!(remove(text, &[Key::Name("b")]).unwrap(), "{\n  \"a\": 1,\n  \"c\": 3\n}");
        let list = r#"{"allow": ["a", "mcp__codemap__*"]}"#;
        let path = [Key::Name("allow"), Key::Place(1)];
        assert_eq!(remove(list, &path).unwrap(), r#"{"allow": ["a"]}"#);
        assert_eq!(remove(r#"{"a": 1}"#, &PATH.map(Key::Name)).unwrap(), r#"{"a": 1}"#);
    }

    #[test]
    fn an_item_goes_behind_the_others() {
        for (text, wanted) in [
            (r#"{"a":[1]}"#, r#"{"a":[1, 2]}"#),
            (r#"{"a":[]}"#, "{\"a\":[\n  2\n]}"),
            ("{\n  \"a\": [\n    1 // one\n  ]\n}", "{\n  \"a\": [\n    1, // one\n    2\n  ]\n}"),
        ] {
            assert_eq!(add_item(text, &["a"], &json!(2)).unwrap(), wanted);
        }
        let Refusal(reason) = add_item("{}", &["a"], &json!(2)).unwrap_err();
        assert_eq!(reason, r#"invalid JSON at offset 0: no list "a""#);
    }
}
