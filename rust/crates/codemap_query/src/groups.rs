//! `--group-by`: rows by owner, folder or package of their file.

use std::fs;
use std::path::{Path, PathBuf};

use codemap_answers::Row;
use codemap_modules::workspace_folders;
use codemap_project::{git, paths};
use codemap_recipes::Group;
use codemap_text::{js, locale_compare};
use indexmap::IndexMap;
use regex::Regex;
use rustc_hash::FxBuildHasher;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::changed::PATHS;
use crate::findings::Findings;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GroupBy {
    /// The first owner in `CODEOWNERS`.
    Owner,
    /// The first folder of the path.
    Directory,
    /// The folder of the workspace.
    Package,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RowGroup {
    pub key: String,
    /// Of the findings, as in [`Findings`].
    pub count: usize,
    pub rows: Vec<Row>,
}

/// The largest group first.
pub fn group_rows(
    rows: Vec<Row>,
    by: GroupBy,
    root: &Path,
    group: Option<&Group>,
) -> Result<Vec<RowGroup>, String> {
    let key_of = Keys::read(by, root)?;
    let mut groups: IndexMap<String, Vec<Row>, FxBuildHasher> = IndexMap::default();
    for row in rows {
        let mut paths = PATHS.iter().filter_map(|column| row.get(*column)?.as_str());
        let path = paths.find(|path| !path.is_empty());
        let key = path.map_or_else(|| "<unknown>".to_owned(), |path| key_of.find(path));
        groups.entry(key).or_default().push(row);
    }
    let groups = groups.into_iter().map(|(key, rows)| {
        let Findings { count, .. } = Findings::count(&rows, group)?;
        Ok(RowGroup { key, count, rows })
    });
    let mut groups: Vec<RowGroup> = groups.collect::<Result<_, String>>()?;
    groups.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| locale_compare(&a.key, &b.key)));
    Ok(groups)
}

enum Keys {
    Owner {
        rules: Vec<(Regex, Option<String>)>,
        prefix: String,
    },
    Directory,
    /// The folders, the longest first.
    Package(Vec<String>),
}

impl Keys {
    fn read(by: GroupBy, root: &Path) -> Result<Self, String> {
        match by {
            GroupBy::Owner => Self::owners(root),
            GroupBy::Directory => Ok(Self::Directory),
            GroupBy::Package => {
                let mut folders = workspace_folders(root);
                folders.sort_by_key(|folder| std::cmp::Reverse(js::utf16_len(folder)));
                Ok(Self::Package(folders))
            }
        }
    }

    /// Of the project, or else of the repository around it.
    fn owners(root: &Path) -> Result<Self, String> {
        let top = git::find_top(root).filter(|top| top != root);
        let folders = [Some(root.to_owned()), top].into_iter().flatten();
        let files: Vec<(PathBuf, PathBuf)> = folders
            .flat_map(|folder| {
                [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]
                    .map(|file| (folder.join(file), folder.clone()))
            })
            .collect();
        let Some((file, folder)) = files.iter().find(|(file, _)| file.exists()) else {
            let files: Vec<String> =
                files.iter().map(|(file, _)| file.display().to_string()).collect();
            return Err(format!(
                "--group-by owner: no CODEOWNERS file found (looked in {}).",
                files.join(", ")
            ));
        };
        let text = fs::read(file).map_err(|error| format!("{}: {error}", file.display()))?;
        let prefix = paths::below(folder, root).filter(|prefix| !prefix.is_empty());
        Ok(Self::Owner {
            rules: rules_in(&String::from_utf8_lossy(&text)),
            prefix: prefix.map_or_default(|prefix| prefix + "/"),
        })
    }

    fn find(&self, path: &str) -> String {
        match self {
            Self::Owner { rules, prefix } => {
                let path = format!("{prefix}{path}");
                // The last rule counts, also if it names nobody.
                let rule = rules.iter().rev().find(|(pattern, _)| pattern.is_match(&path));
                rule.and_then(|(_, owner)| owner.clone()).unwrap_or_else(|| "<no-owner>".to_owned())
            }
            Self::Directory => path.split('/').next().unwrap_or(path).to_owned(),
            Self::Package(folders) => folders
                .iter()
                .find(|folder| {
                    path.strip_prefix(&***folder)
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
                })
                .cloned()
                .unwrap_or_else(|| "<root>".to_owned()),
        }
    }
}

fn rules_in(text: &str) -> Vec<(Regex, Option<String>)> {
    let lines = text.split('\n').map(|line| line.split('#').next().unwrap_or_default());
    lines
        .filter_map(|line| {
            let mut words = line.split(js::is_space).filter(|word| !word.is_empty());
            Some((as_regex(words.next()?), words.next().map(str::to_owned)))
        })
        .collect()
}

/// <https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners#codeowners-syntax>
fn as_regex(pattern: &str) -> Regex {
    let (path, end) = if let Some(folder) = pattern.strip_suffix('/') {
        (folder, "/.*$")
    } else if pattern.ends_with("/*") {
        (pattern, "$")
    } else {
        (pattern, "(?:/.*)?$")
    };
    let start = if path.contains('/') { "^" } else { "^(?:.*/)?" };
    let mut regex = String::from(start);
    let mut left = path.strip_prefix('/').unwrap_or(path);
    let mut is_part_start = true;
    while let Some(first) = left.chars().next() {
        let rest = &left[first.len_utf8()..];
        let mut next = rest;
        if let Some(rest) = left.strip_prefix("**/").filter(|_| is_part_start) {
            regex.push_str("(?:[^/]+/)*");
            left = rest;
            continue;
        }
        match first {
            '/' if rest == "**" => {
                regex.push_str("(?:/.*)?");
                next = "";
            }
            '*' => {
                regex.push_str("[^/]*");
                next = rest.trim_start_matches('*');
            }
            '?' => regex.push_str("[^/]"),
            other => regex.push_str(&regex::escape(&other.to_string())),
        }
        is_part_start = first == '/';
        left = next;
    }
    Regex::new(&(regex + end)).expect("all special characters are escaped")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_patterns_of_github() {
        for (pattern, matching, others) in [
            ("*.js", &["a.js", "x/a.js"][..], &["a.jsx"][..]),
            ("/docs/", &["docs/a/b.md"], &["docs", "x/docs/a.md"]),
            ("docs/*", &["docs/a.md"], &["docs/a/b.md"]),
            ("apps", &["apps", "x/apps/a.ts"], &["myapps/a.ts"]),
            ("**/logs", &["logs/a", "x/y/logs"], &["mylogs"]),
            ("/a/**", &["a", "a/b/c"], &["ab"]),
            ("src/?.ts", &["src/a.ts"], &["src/ab.ts"]),
        ] {
            let regex = as_regex(pattern);
            assert!(matching.iter().all(|path| regex.is_match(path)), "{pattern}: {regex}");
            assert!(!others.iter().any(|path| regex.is_match(path)), "{pattern}: {regex}");
        }
    }
}
