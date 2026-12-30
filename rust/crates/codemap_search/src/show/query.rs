//! `kind:function name:Auth% path:src in:src/**/*.ts save`

use std::path::Path;

use codemap_project::{TypedPaths, paths};
use codemap_text::js;

const FIELDS: [&str; 4] = ["kind", "name", "path", "in"];

/// Names, kinds and places to look for.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Query {
    pub(super) kind: Option<String>,
    pub(super) names: Vec<String>,
    pub(super) words: Vec<String>,
    pub(super) path: Option<String>,
    pub(super) glob: Option<String>,
}

impl Query {
    /// The error is a sentence about the query.
    pub(super) fn read(text: &str) -> Result<Self, String> {
        let text = js::trim(text);
        if text.is_empty() {
            return Err("search query must not be empty.".to_owned());
        }
        let tokens = split(text).ok_or("unclosed quoted value in search query.")?;
        let mut query = Self::default();
        for token in tokens {
            let Some((field, value)) = token.split_once(':').filter(|(field, _)| !field.is_empty())
            else {
                query.words.extend(Some(unquoted(token)).filter(|word| !word.is_empty()));
                continue;
            };
            if !FIELDS.contains(&field) {
                return Err(format!(
                    "unknown search field \"{field}\". Supported: {}.",
                    FIELDS.join(", ")
                ));
            }
            let value = unquoted(value);
            if value.is_empty() {
                return Err(format!("search field \"{field}\" requires a value."));
            }
            let place = match field {
                "name" => {
                    query.names.push(value);
                    continue;
                }
                "kind" => &mut query.kind,
                "path" => &mut query.path,
                _ => &mut query.glob,
            };
            if place.replace(value).is_some() {
                return Err(format!(
                    "duplicate \"{field}\" field — pass at most one {field}: value."
                ));
            }
        }
        if query == Self::default() {
            Err("search query has no filters.".to_owned())
        } else {
            Ok(query)
        }
    }

    /// With paths that count from the root.
    pub(super) fn below(mut self, root: &Path) -> Self {
        self.path = self.path.map(|path| super::below(root, &path));
        self.glob = self.glob.map(|glob| glob_below(root, &glob));
        self
    }

    /// If it asks for one name and for nothing else.
    pub(super) fn exact_name(&self) -> Option<&str> {
        let [name] = &self.names[..] else { return None };
        let is_alone = *self == Self { names: self.names.clone(), ..Self::default() };
        (is_alone && !name.contains('%')).then_some(name)
    }
}

/// Only the part in front of the first `*` is a path.
fn glob_below(root: &Path, glob: &str) -> String {
    let glob = &paths::with_slashes(glob);
    let Some(at) = glob.find(['*', '?', '[']) else { return paths::in_project(root, glob) };
    let (start, pattern) = glob.split_at(at);
    let folder = start.trim_end_matches('/');
    if folder.is_empty() {
        return glob.clone();
    }
    let slash = if start.ends_with('/') { "/" } else { "" };
    format!("{}{slash}{pattern}", paths::in_project(root, folder))
}

/// Reads the paths in a query as someone typed them, see [`TypedPaths`].
pub fn read_typed_query(query: &str, typed: &TypedPaths) -> String {
    let Some(tokens) = split(query) else { return query.to_owned() };
    let read = tokens.into_iter().map(|token| match token.split_once(':') {
        Some((field @ ("path" | "in"), value)) if !value.is_empty() => {
            let path = unquoted(value);
            let read = typed.in_project(&path);
            let quote = if read.contains('"') { '\'' } else { '"' };
            if read == path { token.to_owned() } else { format!("{field}:{quote}{read}{quote}") }
        }
        _ => token.to_owned(),
    });
    read.collect::<Vec<_>>().join(" ")
}

/// At spaces that aren't in quotes. Nothing if a quote isn't closed.
fn split(text: &str) -> Option<Vec<&str>> {
    let mut tokens = Vec::new();
    let mut rest = &text[js::spaces(text)..];
    while !rest.is_empty() {
        let mut end = rest.find(js::is_space).unwrap_or(rest.len());
        if rest.starts_with(['"', '\'']) {
            end = quoted_length(rest)?;
        } else if let Some(colon) = rest[..end].find(':')
            && rest[colon + 1..].starts_with(['"', '\''])
        {
            end = colon + 1 + quoted_length(&rest[colon + 1..])?;
        }
        tokens.push(&rest[..end]);
        rest = &rest[end..];
        rest = &rest[js::spaces(rest)..];
    }
    Some(tokens)
}

/// Up to the quote that is the same as the first one, and has no `\` in front.
fn quoted_length(text: &str) -> Option<usize> {
    let mut chars = text.char_indices();
    let (_, quote) = chars.next()?;
    while let Some((at, c)) = chars.next() {
        if c == quote {
            return Some(at + c.len_utf8());
        }
        if c == '\\' {
            chars.next();
        }
    }
    None
}

fn unquoted(text: &str) -> String {
    let text = js::trim(text);
    let inside =
        ['"', '\''].into_iter().find_map(|quote| text.strip_prefix(quote)?.strip_suffix(quote));
    inside.unwrap_or(text).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_at_spaces_outside_of_quotes() {
        assert_eq!(
            split(r#" kind:class  name:"use Query" 'free text' a"#).unwrap(),
            ["kind:class", r#"name:"use Query""#, "'free text'", "a"]
        );
        assert_eq!(split(r#"name:"a \" b" c"#).unwrap(), [r#"name:"a \" b""#, "c"]);
        assert_eq!(split(r#"name:"open"#), None);
        assert_eq!(split("'open"), None);
    }

    #[test]
    fn reads_fields_and_words() {
        let query = Query::read(r#"kind:function name:Auth% name:"b" path:src/ in:*.ts save"#);
        assert_eq!(
            query.unwrap(),
            Query {
                kind: Some("function".to_owned()),
                names: vec!["Auth%".to_owned(), "b".to_owned()],
                words: vec!["save".to_owned()],
                path: Some("src/".to_owned()),
                glob: Some("*.ts".to_owned()),
            }
        );
    }

    #[test]
    fn says_what_is_wrong() {
        for (query, problem) in [
            ("  ", "search query must not be empty."),
            ("\"\"", "search query has no filters."),
            ("text:a", "unknown search field \"text\". Supported: kind, name, path, in."),
            ("name:", "search field \"name\" requires a value."),
            ("name:'a", "unclosed quoted value in search query."),
            ("kind:a kind:b", "duplicate \"kind\" field — pass at most one kind: value."),
            ("in:a in:b", "duplicate \"in\" field — pass at most one in: value."),
        ] {
            assert_eq!(Query::read(query).unwrap_err(), problem, "{query}");
        }
    }

    #[test]
    fn knows_when_only_a_name_is_asked_for() {
        let name = |query| Query::read(query).unwrap().exact_name().map(str::to_owned);
        assert_eq!(name("name:Auth"), Some("Auth".to_owned()));
        for query in ["name:Auth%", "name:a name:b", "name:a kind:class", "name:a b", "a"] {
            assert_eq!(name(query), None, "{query}");
        }
    }

    #[test]
    fn a_glob_counts_from_the_root_too() {
        let project = if cfg!(windows) { r"C:\project" } else { "/project" };
        let root = Path::new(project);
        assert_eq!(glob_below(root, &format!("{project}/src/**/*.ts")), "src/**/*.ts");
        assert_eq!(glob_below(root, "./src/a*"), "src/a*");
        assert_eq!(glob_below(root, "**/*.ts"), "**/*.ts");
        assert_eq!(glob_below(root, &format!("{project}/src/a.ts")), "src/a.ts");
        if cfg!(windows) {
            for glob in [r"C:\project\src\**\*.ts", r"\\?\C:\project\src\**\*.ts", r"src\**\*.ts"] {
                assert_eq!(glob_below(root, glob), "src/**/*.ts", "{glob}");
            }
        }
    }
}
