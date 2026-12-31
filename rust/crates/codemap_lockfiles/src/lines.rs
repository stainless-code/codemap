//! The part of YAML that pnpm and Yarn write: keys by their indentation. Yarn 1
//! puts a space where YAML has a colon.

use serde_json::Value;

use crate::Ranges;

#[derive(Debug, Default)]
pub(crate) struct Node {
    pub(crate) key: String,
    pub(crate) value: String,
    pub(crate) inside: Vec<Self>,
}

pub(crate) fn read(text: &str, has_colons: bool) -> Node {
    let mut path: Vec<(usize, Node)> = vec![(0, Node::default())];
    for line in text.split('\n') {
        let content = line.trim_ascii();
        // `:` alone ends a long key that began with `?`.
        if content.is_empty() || content.starts_with('#') || content == ":" {
            continue;
        }
        // The top itself is one level above the first column.
        let depth = line.len() - line.trim_ascii_start().len() + 1;
        close(&mut path, depth);
        let (key, value) = entry(content.strip_prefix("? ").unwrap_or(content), has_colons);
        path.push((depth, Node { key, value, inside: Vec::new() }));
    }
    close(&mut path, 1);
    path.swap_remove(0).1
}

/// Puts each node that ends here into the one around it.
fn close(path: &mut Vec<(usize, Node)>, depth: usize) {
    while path.len() > 1 && path.last().is_some_and(|(last, _)| *last >= depth) {
        if let Some((_, node)) = path.pop()
            && let Some((_, around)) = path.last_mut()
        {
            around.inside.push(node);
        }
    }
}

fn entry(content: &str, has_colons: bool) -> (String, String) {
    if !has_colons {
        // `"a@^1", b@^2:` or `version "1.2.3"`
        return match content.strip_suffix(':') {
            Some(key) => (key.to_owned(), String::new()),
            None => split_quoted(content, ' '),
        };
    }
    split_quoted(content, ':')
}

fn split_quoted(content: &str, separator: char) -> (String, String) {
    let quote = content.chars().next().filter(|c| matches!(c, '"' | '\''));
    let end = match quote {
        Some(quote) => content[1..].find(quote).map_or(content.len(), |end| end + 2),
        None if separator == ' ' => content.find(' ').unwrap_or(content.len()),
        None => content
            .find(": ")
            .or_else(|| content.ends_with(':').then(|| content.len() - 1))
            .unwrap_or(content.len()),
    };
    let (key, rest) = content.split_at(end);
    let value = rest.trim_ascii_start();
    let value = value.strip_prefix(separator).unwrap_or(value).trim_ascii();
    (unquoted(key).to_owned(), unquoted(value).to_owned())
}

pub(crate) fn unquoted(text: &str) -> &str {
    let without = |quote: char| text.strip_prefix(quote)?.strip_suffix(quote);
    without('"').or_else(|| without('\'')).unwrap_or(text)
}

impl From<&Value> for Node {
    fn from(value: &Value) -> Self {
        let node = |(key, value): (String, &Value)| Self { key, ..Self::from(value) };
        match value {
            Value::Object(fields) => {
                let fields = fields.iter().map(|(key, value)| (key.clone(), value));
                Self { inside: fields.map(node).collect(), ..Self::default() }
            }
            Value::Array(items) => {
                let items = items.iter().enumerate().map(|(at, value)| (at.to_string(), value));
                Self { inside: items.map(node).collect(), ..Self::default() }
            }
            Value::String(text) => Self { value: text.clone(), ..Self::default() },
            other => Self { value: other.to_string(), ..Self::default() },
        }
    }
}

impl Node {
    pub(crate) fn get(&self, key: &str) -> Option<&Self> {
        self.inside.iter().find(|node| node.key == key)
    }

    pub(crate) fn text(&self, key: &str) -> &str {
        self.get(key).map_or("", |node| &node.value)
    }

    /// The entries of some of the parts, with their values.
    pub(crate) fn ranges(&self, parts: &[&str]) -> Ranges {
        let parts = parts.iter().filter_map(|part| self.get(part));
        parts
            .flat_map(|part| &part.inside)
            .map(|node| {
                // pnpm puts `specifier` and `version` below the name.
                let value = node.get("version").map_or(&node.value, |version| &version.value);
                (node.key.clone(), value.clone())
            })
            .collect()
    }
}
