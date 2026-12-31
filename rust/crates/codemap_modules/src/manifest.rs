//! A `package.json` of the project, and what it says about its entries.

use std::io::ErrorKind;
use std::path::Path;
use std::rc::Rc;

use serde_json::Value;

use crate::deno;
use crate::json::{self, Object};
use crate::paths;

/// The kinds of dependencies, the one that decides last.
pub(crate) const DEPENDENCY_FIELDS: [&str; 4] =
    ["peerDependencies", "optionalDependencies", "devDependencies", "dependencies"];

pub(crate) struct Manifest {
    pub(crate) folder: String,
    pub(crate) fields: Object,
    /// Otherwise it is a `deno.json` alone.
    pub(crate) has_package_json: bool,
    /// Deno has no conditions: an entry in `exports` is the file itself.
    pub(crate) has_exports_of_deno: bool,
}

#[derive(Clone)]
pub(crate) enum Found {
    Nothing,
    /// There is one, but nobody can say what it means.
    Unreadable,
    Manifest(Rc<Manifest>),
}

enum Read {
    Nothing,
    Unreadable,
    Fields(Object),
}

impl Manifest {
    pub(crate) fn read(root: &Path, folder: &str) -> Found {
        let fields = match Self::read_package_json(root, folder) {
            Read::Unreadable => return Found::Unreadable,
            Read::Fields(fields) => Some(fields),
            Read::Nothing => None,
        };
        let has_package_json = fields.is_some();
        let has_exports = fields.as_ref().is_some_and(|fields| fields.contains_key("exports"));
        let fields = deno::add_to_manifest(root, folder, fields);
        fields.map_or(Found::Nothing, |fields| {
            let has_exports_of_deno = !has_exports && fields.contains_key("exports");
            let folder = folder.to_owned();
            Found::Manifest(Rc::new(Self { folder, fields, has_package_json, has_exports_of_deno }))
        })
    }

    fn read_package_json(root: &Path, folder: &str) -> Read {
        let file = paths::join(folder, "package.json");
        let path = root.join(&file);
        match codemap_disk::metadata(&path) {
            Ok(meta) if !meta.is_file() => return Read::Nothing,
            Ok(_) => {}
            Err(error) => {
                return match error.kind() {
                    ErrorKind::NotFound | ErrorKind::NotADirectory => Read::Nothing,
                    _ => Read::Unreadable,
                };
            }
        }
        if is_outside(root, &file) {
            return Read::Nothing;
        }
        let bytes = codemap_disk::read(&path).ok();
        let Some(value) = bytes.and_then(|bytes| json::parse(&String::from_utf8_lossy(&bytes)))
        else {
            return Read::Unreadable;
        };
        match value {
            Value::Object(fields) => Read::Fields(fields),
            Value::Array(_) => Read::Fields(Object::new()),
            _ => Read::Nothing,
        }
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
        dependency_in(&self.fields, name)
    }
}

pub(crate) fn dependency_in<'a>(fields: &'a Object, name: &str) -> Option<&'a Value> {
    DEPENDENCY_FIELDS.iter().rev().find_map(|field| fields.get(*field)?.get(name))
}

/// Below a link that leads out of the project.
pub(crate) fn is_outside(root: &Path, file: &str) -> bool {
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
}
