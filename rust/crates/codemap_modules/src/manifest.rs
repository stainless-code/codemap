//! A `package.json` of the project, and what it says about its entries.

use std::io::ErrorKind;
use std::path::Path;
use std::rc::Rc;

use serde_json::Value;

use crate::json::{self, Object};
use crate::paths;

/// The kinds of dependencies, the one that decides last.
pub(crate) const DEPENDENCY_FIELDS: [&str; 4] =
    ["peerDependencies", "optionalDependencies", "devDependencies", "dependencies"];

pub(crate) struct Manifest {
    pub(crate) folder: String,
    pub(crate) fields: Object,
}

#[derive(Clone)]
pub(crate) enum Found {
    Nothing,
    /// There is one, but nobody can say what it means.
    Unreadable,
    Manifest(Rc<Manifest>),
}

impl Manifest {
    pub(crate) fn read(root: &Path, folder: &str) -> Found {
        let file = paths::join(folder, "package.json");
        let path = root.join(&file);
        match path.metadata() {
            Ok(meta) if !meta.is_file() => return Found::Nothing,
            Ok(_) => {}
            Err(error) => {
                return match error.kind() {
                    ErrorKind::NotFound | ErrorKind::NotADirectory => Found::Nothing,
                    _ => Found::Unreadable,
                };
            }
        }
        if is_outside(root, &file) {
            return Found::Nothing;
        }
        let Some(value) = std::fs::read(path).ok().and_then(|bytes| {
            let text = String::from_utf8_lossy(&bytes);
            json::parse(text.strip_prefix('\u{feff}').unwrap_or(&text))
        }) else {
            return Found::Unreadable;
        };
        let fields = match value {
            Value::Object(fields) => fields,
            Value::Array(_) => Object::new(),
            _ => return Found::Nothing,
        };
        Found::Manifest(Rc::new(Self { folder: folder.to_owned(), fields }))
    }

    pub(crate) fn name(&self) -> Option<&str> {
        self.fields.get("name")?.as_str()
    }

    /// `null` is the same as nothing.
    pub(crate) fn field(&self, name: &str) -> Option<&Value> {
        self.fields.get(name).filter(|value| !value.is_null())
    }

    pub(crate) fn types(&self) -> Option<&Value> {
        self.field("types").or_else(|| self.fields.get("typings"))
    }

    /// The range that it asks for.
    pub(crate) fn dependency(&self, name: &str) -> Option<&Value> {
        DEPENDENCY_FIELDS.iter().rev().find_map(|field| self.fields.get(*field)?.get(name))
    }
}

/// Below a link that leads out of the project.
fn is_outside(root: &Path, file: &str) -> bool {
    let path = paths::resolve(root, file);
    !path.starts_with(root)
        || paths::existing_real_path(&path).is_some_and(|real| !real.starts_with(root))
}

/// The value for `subpath`, and what its `*` stands for.
pub(crate) fn entry_of<'a>(exports: &'a Value, subpath: &'a str) -> (Option<&'a Value>, &'a str) {
    let entries =
        exports.as_object().filter(|entries| entries.keys().any(|key| key.starts_with(['.', '#'])));
    let Some(entries) = entries else {
        return ((subpath == ".").then_some(exports), "");
    };
    if let Some(entry) = entries.get(subpath) {
        return (Some(entry), "");
    }
    let mut longest = 0;
    let mut found = (None, "");
    for (key, entry) in entries {
        let mut parts = key.split('*');
        let (Some(before), Some(after)) = (parts.next(), parts.next()) else {
            continue;
        };
        let rest = subpath.strip_prefix(before).and_then(|rest| rest.strip_suffix(after));
        if let Some(rest) = rest
            && before.len() > longest
        {
            longest = before.len();
            found = (Some(entry), rest);
        }
    }
    found
}

/// `replaceAll("*", star)` of JavaScript, where `$&` and the like in `star`
/// have a meaning.
pub(crate) fn replace_stars(path: &str, star: &str) -> String {
    let mut out = String::with_capacity(path.len() + star.len());
    let mut done = 0;
    for (at, _) in path.match_indices('*') {
        out.push_str(&path[done..at]);
        done = at + 1;
        let mut rest = star;
        while let Some(dollar) = rest.find('$') {
            out.push_str(&rest[..dollar]);
            let meant = match rest.as_bytes().get(dollar + 1) {
                Some(b'$') => Some("$"),
                Some(b'&') => Some("*"),
                Some(b'`') => Some(&path[..at]),
                Some(b'\'') => Some(&path[at + 1..]),
                _ => None,
            };
            out.push_str(meant.unwrap_or("$"));
            rest = &rest[dollar + if meant.is_some() { 2 } else { 1 }..];
        }
        out.push_str(rest);
    }
    out.push_str(&path[done..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_longest_key_with_a_star_wins() {
        let exports = json::parse(r#"{"./*": 1, "./a/*.js": 2, "./a/b.js": 3}"#).unwrap();
        assert_eq!(entry_of(&exports, "./a/b.js"), (Some(&Value::from(3)), ""));
        assert_eq!(entry_of(&exports, "./a/c.js"), (Some(&Value::from(2)), "c"));
        assert_eq!(entry_of(&exports, "./x"), (Some(&Value::from(1)), "x"));
        assert_eq!(entry_of(&exports, "."), (None, ""));
    }

    #[test]
    fn a_dollar_is_replaced_like_in_javascript() {
        assert_eq!(replace_stars("./src/*/*.ts", "a$b"), "./src/a$b/a$b.ts");
        assert_eq!(replace_stars("a*b", "$$"), "a$b");
        assert_eq!(replace_stars("a*b", "$&$`$'"), "a*abb");
    }
}
