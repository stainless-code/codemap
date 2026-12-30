//! Whether an import that leads to no file belongs to a library. If not, it is
//! broken, or leads to a file that a build writes.

use std::path::Path;

use crate::json;
use crate::resolver::Resolver;
use crate::specifier::Importer;

pub(crate) struct Libraries {
    /// The name of the package in the root of the project.
    own_name: Option<String>,
}

impl Libraries {
    pub(crate) fn new(root: &Path) -> Self {
        let manifest = codemap_disk::read(&root.join("package.json")).ok();
        let manifest =
            manifest.and_then(|bytes| json::parse_object(&String::from_utf8_lossy(&bytes)));
        let name = manifest.and_then(|manifest| Some(manifest.get("name")?.as_str()?.to_owned()));
        Self { own_name: name.filter(|name| !name.is_empty()) }
    }

    pub(crate) fn has(&self, resolver: &Resolver, file: &str, specifier: &str) -> bool {
        if Importer::of(file) == Importer::Stylesheet {
            let is_url = specifier.starts_with("//");
            return file_name(specifier).map_or_else(
                || is_url || !specifier.starts_with(['.', '/']),
                |name| resolver.is_installed(file, name),
            );
        }
        // Behind `#` is a file of the package itself.
        if specifier.is_empty() || specifier.starts_with(['.', '/', '#']) || is_drive(specifier) {
            return false;
        }
        has_scheme(specifier) || !(self.is_own_name(specifier) || resolver.is_own(file, specifier))
    }

    fn is_own_name(&self, specifier: &str) -> bool {
        let rest = self.own_name.as_ref().and_then(|name| specifier.strip_prefix(name.as_str()));
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    }
}

/// `a.css` of `@import "a.css?x"`: a file beside, or a package with that name.
fn file_name(specifier: &str) -> Option<&str> {
    let end = specifier.find(['@', '/', '#', '~', ':', '?']).unwrap_or(specifier.len());
    let (name, rest) = specifier.split_at(end);
    let is_css = name.len() > 4 && name.to_ascii_lowercase().ends_with(".css");
    (is_css && (rest.is_empty() || rest.starts_with(['?', '#']))).then_some(name)
}

/// `C:\a`
fn is_drive(specifier: &str) -> bool {
    matches!(specifier.as_bytes(), [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic())
}

/// `node:fs`, `https://a`
fn has_scheme(specifier: &str) -> bool {
    let is_part = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'.' | b'-');
    specifier.split_once(':').is_some_and(|(scheme, _)| {
        scheme.starts_with(|first: char| first.is_ascii_alphabetic()) && scheme.bytes().all(is_part)
    })
}
