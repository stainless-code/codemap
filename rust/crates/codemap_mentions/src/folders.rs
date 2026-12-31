//! Folders that code names, and patterns that it gives to `glob`: something may load
//! every file there.

use std::sync::LazyLock;

use codemap_modules::paths::{folder_of, join};
use codemap_text::escaped_glob;
use regex::Regex;

use crate::Place;
use crate::names::{Fitting, Names};

const ENDS: [&str; 8] = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];

pub(crate) fn uses(text: &str, named_in: &str, names: &Names) -> Vec<Place> {
    let mut found = Vec::new();
    let mut add = |at, paths: crate::Paths| {
        if !paths.is_empty() {
            found.push(Place { at, paths, is_string: true });
        }
    };
    let folders = own_paths(text).into_iter().filter(|(_, path)| !ends_as_file(path));
    for (at, folder) in folders.chain(options(text)) {
        add(at, names.files_in_folder(&folder, named_in));
    }
    for (at, pattern) in patterns(text) {
        let homes = [names.package_of(named_in), ".", folder_of(named_in)];
        let places = homes.map(|home| vec![join(&escaped_glob(home), &pattern)]).to_vec();
        add(at, names.files_fitting(&Fitting { places, is_named: None }));
    }
    found
}

/// `join(__dirname, "..", "schema/migrations")`, seen from the folder of the file: a
/// folder or a file. A single name such as `"plugins"` is one, too.
pub(crate) fn own_paths(text: &str) -> Vec<(usize, String)> {
    static JOINED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"\b(?:join|resolve)\(\s*(?:__dirname|import\.meta\.dirname)((?:\s*,\s*(?:"[^"\n]*"|'[^'\n]*'))+)\s*,?\s*\)|\bnew URL\(\s*["']([^"'\n]*)["']\s*,\s*import\.meta\.url"#,
        )
        .expect("a valid pattern")
    });
    if !text.contains("dirname") && !text.contains("import.meta.url") {
        return Vec::new();
    }
    let found = JOINED.captures_iter(text).map(|found| {
        let at = found.get(0).expect("the whole match").start();
        let path = match (found.get(1), found.get(2)) {
            (Some(parts), _) => {
                strings(parts.as_str()).map(|(_, part)| part).collect::<Vec<_>>().join("/")
            }
            (_, url) => url.map_or("", |url| url.as_str()).to_owned(),
        };
        (at, if path.starts_with('.') { path } else { format!("./{path}") })
    });
    found.filter(|(at, _)| !is_alias(&text[..*at])).collect()
}

/// `"@lib": new URL("./lib", import.meta.url)` only gives imports another name, and
/// the index follows them.
fn is_alias(before: &str) -> bool {
    static KEY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?:["'`]|\breplacement)\s*:[^,;:]*$"#).expect("a valid pattern")
    });
    let line = before.rfind('\n').map_or(0, |end| end + 1);
    KEY.is_match(&before[line..])
}

/// In a config: `"rulesDirectory": ["./tools/rules/"]`, `run = "email dev --dir src/emails"`
pub(crate) fn uses_in_config(
    text: &str,
    named_in: &str,
    names: &Names,
    has_commands: bool,
) -> Vec<Place> {
    static OPTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"--([\w-]*(?:dir|directory|folder))[= ]["']?([\w@./-]+/[\w@.-]+)"#)
            .expect("a valid pattern")
    });
    let mut folders = options(text);
    // `"rootDir"` and `"path"` in a tsconfig say where code is, and load none.
    folders.retain(|(at, _)| {
        let key = text[..*at].rsplit(':').nth(1).unwrap_or_default().trim_ascii_end();
        let key = key.trim_end_matches(['"', '\'']).rsplit(['"', '\'']).next().unwrap_or_default();
        !matches!(key, "path" | "rootDir" | "rootDirs" | "directory" | "workingDirectory")
    });
    let commands = if has_commands { text } else { "" };
    folders.extend(OPTION.captures_iter(commands).filter_map(|option| {
        let path = option.get(2)?;
        let first = option[1].split('-').find(|part| !part.is_empty())?;
        (!is_left_out(first)).then(|| (path.start(), path.as_str().to_owned()))
    }));
    let places = folders.into_iter().map(|(at, folder)| Place {
        at,
        paths: names.files_in_folder(&folder, named_in),
        is_string: true,
    });
    places.filter(|place| !place.paths.is_empty()).collect()
}

/// `migrationFolder: "db/migrations"`, `pagesDir: "pages"`
fn options(text: &str) -> Vec<(usize, String)> {
    /// Begins with the end of a name, because most words of a text have none of them.
    static OPTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?:path|Path|dirs?|Dirs?|directory|Directory|directories|Directories|folders?|Folders?)["']?\s*:\s*(\[[^\]]*\]|["'][^"'\n]+["'])"#,
        )
        .expect("a valid pattern")
    });
    let mut found = Vec::new();
    for option in OPTION.captures_iter(text) {
        let whole = option.get(0).expect("the whole match");
        if is_left_out(&text[..whole.start()]) {
            continue;
        }
        let value = option.get(1).expect("a part of each match");
        for (at, path) in strings(value.as_str()) {
            let is_plain = !path.contains(['*', '{', '$', ':']) && !path.starts_with('/');
            if is_plain && path.contains('/') && !ends_as_file(path) {
                found.push((value.start() + at, path.to_owned()));
            }
        }
    }
    found
}

/// Whether the name that `before` ends with is about files that a program writes, or
/// about tests, of which a runner takes no other files.
fn is_left_out(before: &str) -> bool {
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let start = before.rfind(|c| !is_word(c)).map_or(0, |end| before.ceil_char_boundary(end + 1));
    let name = before[start..].to_ascii_lowercase();
    ["out", "dist", "build", "cache", "dest", "target", "test"]
        .iter()
        .any(|start| name.starts_with(start))
}

/// `glob(["src/runtime/**/*.ts", "!src/**/*.d.ts"])`
fn patterns(text: &str) -> Vec<(usize, String)> {
    static GLOB: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(import\.meta\.)?\b(?:glob|globSync|globby|globbySync|fg|fastGlob|tinyglobby)(?:\.\w+)?\(\s*(\[[^\]]*\]|["'`][^"'`\n]+["'`])"#,
        )
        .expect("a valid pattern")
    });
    if !text.contains("lob") && !text.contains("fg") {
        return Vec::new();
    }
    let mut found = Vec::new();
    // `patterns` knows what `import.meta.glob` loads.
    for call in GLOB.captures_iter(text).filter(|call| call.get(1).is_none()) {
        let value = call.get(2).expect("a part of each match");
        for (at, pattern) in strings(value.as_str()) {
            let start = pattern.split(['*', '{', '[', '?']).next().unwrap_or_default();
            let has_folder = start.trim_start_matches(['.', '/']).contains('/');
            if has_folder && start.len() < pattern.len() && !pattern.contains("${") {
                found.push((value.start() + at, pattern.to_owned()));
            }
        }
    }
    found
}

fn strings(text: &str) -> impl Iterator<Item = (usize, &str)> {
    static STRING: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#""([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`"#).expect("a valid pattern")
    });
    STRING.captures_iter(text).filter_map(|found| {
        let inner = found.iter().skip(1).flatten().next()?;
        Some((inner.start(), inner.as_str()))
    })
}

fn ends_as_file(path: &str) -> bool {
    ENDS.iter().any(|end| path.ends_with(end))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(found: Vec<(usize, String)>) -> Vec<String> {
        found.into_iter().map(|(_, path)| path).collect()
    }

    #[test]
    fn code_names_a_path_beside_itself() {
        for (text, path) in [
            ("join(import.meta.dirname, '..', 'schema/migrations')", "../schema/migrations"),
            ("path.join(__dirname, \"../theme\")", "../theme"),
            ("fileURLToPath(new URL('./runtime/', import.meta.url))", "./runtime/"),
            ("path.join(import.meta.dirname, 'lib', 'helpers.js')", "./lib/helpers.js"),
        ] {
            assert_eq!(paths(own_paths(text)), [path], "{text}");
        }
        for text in [
            "join(__dirname, name)",
            "join(root, 'a')",
            "'@a': join(__dirname, 'a')",
            "{ find: 'a', replacement: resolve(__dirname, 'a') }",
        ] {
            assert!(own_paths(text).is_empty(), "{text}");
        }
    }

    #[test]
    fn an_option_names_a_folder() {
        assert_eq!(paths(options("{ path: '_docs/_pages tests' }")), ["_docs/_pages tests"]);
        assert_eq!(paths(options("migrationDirs: ['db/a', 'db/b']")), ["db/a", "db/b"]);
        for text in [
            "outDir: 'dist/x'",
            "testDir: './web/e2e'",
            "path: '/api/users'",
            "title: 'a/b'",
            "path: 'users/:id'",
        ] {
            assert!(options(text).is_empty(), "{text}");
        }
    }

    #[test]
    fn code_looks_for_files_by_a_pattern() {
        let text = "await glob([\"src/run/**/*.ts\", \"src/*/run/*.ts\"], { cwd })";
        assert_eq!(paths(patterns(text)), ["src/run/**/*.ts", "src/*/run/*.ts"]);
        for text in ["glob('**/*.ts')", "files: ['src/**/*.ts']", "glob('src/a.ts')"] {
            assert!(patterns(text).is_empty(), "{text}");
        }
    }
}
