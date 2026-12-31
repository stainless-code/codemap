//! Files that code finds by their name on the disk, and then loads:
//! `walk("src/api", (name) => name === "contract.ts")` with an `import(path)`.

use std::sync::LazyLock;

use codemap_modules::load_patterns::package_of;
use codemap_modules::paths::{folder_of, name_of};
use codemap_project::Config;
use codemap_search::files;
use regex::Regex;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::comments::Comments;
use crate::names::stem_of;
use crate::{BIGGEST, Problem};

/// A file with such a name, and the place that has the name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LookedFor {
    pub path: String,
    pub seen_at: String,
}

/// Files with an `import(path)` that nobody can follow, and those that they
/// import: one of them often makes the list of paths.
const SEEKERS: &str = "
    SELECT DISTINCT d.file_path AS loader, d.file_path
    FROM dynamic_imports d CROSS JOIN files f ON f.path = d.file_path
    WHERE d.source_kind = 'expression' AND d.resolved_path IS NULL AND f.language <> 'python'
    UNION
    SELECT DISTINCT d.file_path, i.to_path
    FROM dynamic_imports d CROSS JOIN files f ON f.path = d.file_path
    CROSS JOIN dependencies i ON i.from_path = d.file_path
    WHERE d.source_kind = 'expression' AND d.resolved_path IS NULL AND f.language <> 'python'
    ORDER BY 1, 2";

/// Those that no import leads to.
const FILES: &str = "
    SELECT f.path FROM files f
    WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
      AND NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = f.path AND d.from_path <> f.path)
    ORDER BY f.path";

/// So many files have these names that the folder has to be named, too.
const ORDINARY: [&str; 13] = [
    "app",
    "config",
    "constants",
    "helpers",
    "index",
    "main",
    "mod",
    "server",
    "test",
    "types",
    "util",
    "utils",
    "vite.config",
];
/// They say nothing about a file in them.
const ORDINARY_FOLDERS: [&str; 5] = ["app", "lib", "node_modules", "packages", "src"];
/// Code mostly names these endings to leave the files out.
const LEFT_OUT: [&str; 7] = [".", ".d", ".test", ".spec", ".e2e", ".config", ".stories"];

pub fn find_looked_for(db: &Connection, config: &Config) -> Result<Vec<LookedFor>, Problem> {
    let mut seekers = db.prepare(SEEKERS)?;
    let seekers: Vec<(String, String)> =
        seekers.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
    if seekers.is_empty() {
        return Ok(Vec::new());
    }
    let column = |sql: &str| -> rusqlite::Result<Vec<String>> {
        db.prepare(sql)?.query_map([], |row| row.get(0))?.collect()
    };
    let paths = column(FILES)?;
    let packages: FxHashSet<String> = column(
        "SELECT rtrim(substr(path, 1, length(path) - length('package.json')), '/')
         FROM files WHERE '/' || path GLOB '*/package.json'",
    )?
    .into_iter()
    .collect();
    let mut found = Vec::new();
    let mut listed = FxHashSet::default();
    let mut bytes = Vec::new();
    for (loader, seeker) in &seekers {
        if files::read(&config.root, seeker, BIGGEST, &mut bytes).is_err() {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let sought = names_in(&text, seeker);
        let folders = folders_in(&text);
        let package = package_of(loader, |folder| packages.contains(folder));
        for path in paths.iter().filter(|path| *path != seeker && is_below(package, path)) {
            let Some(name) = sought.iter().find(|name| name.fits(path, &folders)) else { continue };
            if listed.insert(path) {
                found.push(LookedFor {
                    path: path.clone(),
                    seen_at: format!("{seeker}:{}", name.line),
                });
            }
        }
    }
    Ok(found)
}

fn is_below(folder: &str, path: &str) -> bool {
    folder == "." || path.strip_prefix(folder).is_some_and(|rest| rest.starts_with('/'))
}

#[derive(Debug, PartialEq, Eq)]
enum Name {
    /// `contract.ts`
    Whole(String),
    /// `.route` of `.route.ts`, `-worker` of `-worker.js`
    Ending(String),
}

struct Sought {
    name: Name,
    line: usize,
}

impl Sought {
    fn fits(&self, path: &str, folders: &FxHashSet<&str>) -> bool {
        let name = name_of(path);
        let stem = stem_of(name);
        match &self.name {
            Name::Ending(ending) => stem.len() > ending.len() && stem.ends_with(ending),
            Name::Whole(whole) => {
                let mut around = folder_of(path).rsplit('/').take(2);
                name == whole
                    && (!ORDINARY.contains(&stem) || around.any(|folder| folders.contains(folder)))
            }
        }
    }
}

fn names_in(text: &str, path: &str) -> Vec<Sought> {
    /// `"contract.ts"`, `".route.ts"` and `"**/*.route.ts"`
    static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"["'`](?:[^"'`\s]*\*)?([\w.-]+\.[cm]?[jt]sx?)["'`]"#).expect("a valid pattern")
    });
    /// `/\.route\.tsx?$/`
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\\(\.[\w-]+)\\\.[\w()\[\]|?:]*s[\w()|?]*\$/").expect("a valid pattern")
    });
    let quoted = QUOTED.captures_iter(text).map(|found| {
        let name = found.get(1).expect("a part of each match");
        let is_ending = name.as_str().starts_with(['.', '-', '_']);
        let is_ending = is_ending || text[..name.start()].ends_with('*');
        let stem = stem_of(name.as_str()).to_owned();
        let name_there =
            if is_ending { Name::Ending(stem) } else { Name::Whole(name.as_str().to_owned()) };
        (name.start(), name_there)
    });
    let patterns = PATTERN.captures_iter(text).map(|found| {
        let ending = found.get(1).expect("a part of each match");
        (ending.start(), Name::Ending(ending.as_str().to_owned()))
    });
    let mut comments = Comments::new(path, text);
    quoted
        .chain(patterns)
        .filter(|(at, name)| {
            let says_something = match name {
                Name::Ending(ending) => ending.len() > 1 && !LEFT_OUT.contains(&ending.as_str()),
                Name::Whole(_) => true,
            };
            says_something && !comments.has(*at)
        })
        .map(|(at, name)| Sought { name, line: text[..at].matches('\n').count() + 1 })
        .collect()
}

/// The last part of each text that can be a folder: `plugins` of `"./src/plugins"`.
fn folders_in(text: &str) -> FxHashSet<&str> {
    static FOLDER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"["'`](?:[\w@.-]*/)*([\w@-]+)/?["'`]"#).expect("a valid pattern")
    });
    let folders =
        FOLDER.captures_iter(text).map(|found| found.get(1).map_or("", |last| last.as_str()));
    folders.filter(|folder| !ORDINARY_FOLDERS.contains(folder)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn finds(text: &str, path: &str) -> bool {
        let folders = folders_in(text);
        names_in(text, "src/load.ts").iter().any(|name| name.fits(path, &folders))
    }

    #[test]
    fn code_names_a_file_or_an_ending() {
        for (text, path) in [
            ("walk(api, (name) => name === 'contract.ts')", "src/api/users/contract.ts"),
            ("files.filter((f) => f.endsWith('.route.ts'))", "src/a/users.route.ts"),
            ("glob('src/**/*.route.ts')", "src/a/users.route.js"),
            ("files.filter((f) => f.endsWith(\"-worker.js\"))", "src/mail-worker.ts"),
            (r"files.filter((f) => /\.route\.(?:ts|js)$/.test(f))", "src/a/users.route.ts"),
            (r"const ROUTE = /^.+\.route\.[jt]sx?$/;", "src/a/users.route.tsx"),
            ("join(root, 'src/plugins', name, 'index.ts')", "src/plugins/mail/index.ts"),
        ] {
            assert!(finds(text, path), "{text}");
        }
    }

    #[test]
    fn some_names_say_too_little() {
        for (text, path) in [
            ("join(folder, 'index.ts')", "src/a/index.ts"),
            ("join('src', name, 'index.ts')", "src/a/index.ts"),
            ("join('plugins', name, 'index.ts')", "src/plugins/mail/lib/index.ts"),
            ("name.endsWith('.ts')", "src/a.ts"),
            ("!name.endsWith('.d.ts')", "src/a.d.ts"),
            ("!name.endsWith('.test.ts')", "src/a.test.ts"),
            ("// like contract.ts or 'contract.ts'\n", "src/contract.ts"),
            ("load('./other/contract.ts')", "src/contract.ts"),
            ("name === 'contract.ts'", "src/my-contract.ts"),
        ] {
            assert!(!finds(text, path), "{text}");
        }
    }
}
