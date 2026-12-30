//! What kind of text stands behind `from`, without a look at the disk.

use crate::json::is_line_break;
use crate::paths::extension;

/// What an import is resolved for: the order of the extensions differs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Importer {
    TypeScript,
    JavaScript,
    Stylesheet,
}

impl Importer {
    pub(crate) fn of(path: &str) -> Self {
        match extension(path).to_lowercase().as_str() {
            ".css" => Self::Stylesheet,
            ".js" | ".jsx" | ".mjs" | ".cjs" => Self::JavaScript,
            _ => Self::TypeScript,
        }
    }
}

/// The first ending that is tried for one that is written: `./a.js` is `./a.ts`
/// for TypeScript.
const FIRST_ENDINGS: [(&str, &str); 3] = [(".js", ".ts"), (".mjs", ".mts"), (".cjs", ".cts")];

impl Importer {
    /// Whether no other file for `place` would go before `found`.
    pub(crate) fn takes_first(self, place: &str, found: &str) -> bool {
        let ending = FIRST_ENDINGS.into_iter().find(|(written, _)| extension(place) == *written);
        match (self, ending) {
            (Self::TypeScript, Some((written, first))) => {
                let name = found.strip_suffix(first);
                name.is_some() && name == place.strip_suffix(written)
            }
            (Self::JavaScript, Some(_)) => found == place,
            _ => found == place || found.strip_suffix(".ts") == Some(place),
        }
    }
}

/// `./a`, `..`, but not `.a`.
pub(crate) fn is_relative(specifier: &str) -> bool {
    let rest = specifier.strip_prefix('.').map(|rest| rest.strip_prefix('.').unwrap_or(rest));
    rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// `./icon.svg?raw` and `./worker?worker` use the file before the `?`.
pub(crate) fn without_query(specifier: &str) -> &str {
    let last_line = specifier.rfind(is_line_break).unwrap_or(0);
    specifier[last_line..].find('?').map_or(specifier, |query| &specifier[..last_line + query])
}

/// A file, not a package or a URL.
pub(crate) fn is_css_file(specifier: &str) -> bool {
    if specifier.starts_with("./") || specifier.starts_with("../") {
        return true;
    }
    let before_colon = specifier.split(':').next().unwrap_or_default();
    let is_end = |end: &str| end.is_empty() || end.starts_with(['?', '#']);
    // `.css` can't be the first character, nor directly follow a missing one.
    let Some(first) = specifier.chars().next().filter(|first| !"@/#~:".contains(*first)) else {
        return false;
    };
    let lower = before_colon.to_ascii_lowercase();
    lower
        .match_indices(".css")
        .any(|(at, end)| at >= first.len_utf8() && is_end(&specifier[at + end.len()..]))
}

pub(crate) fn is_in_node_modules(path: &str) -> bool {
    path.starts_with("node_modules/") || path.contains("/node_modules/")
}

/// `react`, `@scope/name/part`, but not `#name`, `node:fs` or `~/name`.
pub(crate) fn is_package(specifier: &str) -> bool {
    let is_name = |text: &str| {
        !text.starts_with(['.', '/', '#', '@', ':'])
            && text.split('/').next().is_some_and(|name| !name.is_empty() && !name.contains(':'))
    };
    let without_scope = specifier
        .strip_prefix('@')
        .and_then(|rest| rest.split_once('/'))
        .filter(|(scope, _)| !scope.is_empty());
    without_scope.map_or_else(|| is_name(specifier), |(_, name)| is_name(name))
}

/// `@scope/name` of `@scope/name/part`.
pub fn package_name(specifier: &str) -> &str {
    let parts = if specifier.starts_with('@') { 2 } else { 1 };
    specifier.match_indices('/').nth(parts - 1).map_or(specifier, |(end, _)| &specifier[..end])
}

/// `module.builtinModules` of Node.
const BUILT_IN: &[&str] = &[
    "_http_agent",
    "_http_client",
    "_http_common",
    "_http_incoming",
    "_http_outgoing",
    "_http_server",
    "_stream_duplex",
    "_stream_passthrough",
    "_stream_readable",
    "_stream_transform",
    "_stream_wrap",
    "_stream_writable",
    "_tls_common",
    "_tls_wrap",
    "assert",
    "assert/strict",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "diagnostics_channel",
    "dns",
    "dns/promises",
    "domain",
    "events",
    "fs",
    "fs/promises",
    "http",
    "http2",
    "https",
    "inspector",
    "inspector/promises",
    "module",
    "net",
    "os",
    "path",
    "path/posix",
    "path/win32",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "readline/promises",
    "repl",
    "stream",
    "stream/consumers",
    "stream/promises",
    "stream/web",
    "string_decoder",
    "sys",
    "timers",
    "timers/promises",
    "tls",
    "trace_events",
    "tty",
    "url",
    "util",
    "util/types",
    "v8",
    "vm",
    "wasi",
    "worker_threads",
    "zlib",
];

/// `fs` or `node:fs`
pub fn is_built_in(specifier: &str) -> bool {
    BUILT_IN.contains(&specifier.strip_prefix("node:").unwrap_or(specifier))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_ends_the_path() {
        assert_eq!(without_query("./a?raw?b"), "./a");
        assert_eq!(without_query("a?b\n?c"), "a?b\n");
        assert_eq!(without_query("a?b\nc"), "a?b\nc");
    }

    #[test]
    fn stylesheets_import_files_and_not_packages() {
        for file in ["./a", "../a", "a.css", "a/b.CSS?x", "x.css.css", "a.css#b"] {
            assert!(is_css_file(file), "{file}");
        }
        for other in ["a", ".css", "@a/b.css", "~a.css", "https://a/b.css", "a.cssx", ""] {
            assert!(!is_css_file(other), "{other}");
        }
    }

    #[test]
    fn a_package_has_a_name() {
        for package in ["react", "react/jsx", "@a/b", "@a/b/c", "a b"] {
            assert!(is_package(package), "{package}");
        }
        for other in ["", "./a", "/a", "#a", "node:fs", "@/a", "~:a", "@a", "@a/", "@a/.b"] {
            assert!(!is_package(other), "{other}");
        }
        assert_eq!(package_name("@a/b/c"), "@a/b");
        assert_eq!(package_name("a/b"), "a");
    }
}
