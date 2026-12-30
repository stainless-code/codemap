//! Files that the project has, but that nobody reads.

use std::fs;

use codemap_project::config::is_default_include;
use codemap_project::{Config, Refusal, find_files, git, paths};
use codemap_text::js;
use rusqlite::Connection;

use crate::Problem;
use crate::sql::has_rows;
use crate::words::with_commas;

/// Their scripts are read, unless `include` leaves them out.
const SCRIPT_PARTS: [&str; 4] = ["astro", "mdx", "svelte", "vue"];

/// Says which files could hold a use that the index doesn't know, and that
/// therefore a list is unsafe.
pub fn left_out_note(
    db: &Connection,
    config: &Config,
    effect: &str,
) -> Result<Option<String>, Problem> {
    if is_default_include(&config.include) {
        return Ok(None);
    }
    let mut left_out = Vec::new();
    for path in script_files(config)? {
        if !has_rows(db, "SELECT 1 FROM files WHERE path = ?", [&path])? {
            left_out.push(path);
        }
    }
    let kinds = SCRIPT_PARTS.iter().filter_map(|kind| {
        let end = format!(".{kind}");
        match left_out.iter().filter(|path| path.ends_with(&end)).count() {
            0 => None,
            1 => Some(format!("1 .{kind} file")),
            many => Some(format!("{} .{kind} files", with_commas(many))),
        }
    });
    let kinds: Vec<_> = kinds.collect();
    if kinds.is_empty() {
        return Ok(None);
    }
    let (verb, them) = if left_out.len() == 1 { ("isn't", "it") } else { ("aren't", "them") };
    Ok(Some(format!(
        "This list is unsafe: {} {verb} read, {effect}. `include` in the Codemap config leaves {them} out.",
        in_a_row(&kinds)
    )))
}

fn script_files(config: &Config) -> Result<Vec<String>, Refusal> {
    let root = &config.root;
    let mut found = if let Some(listed) = git::list_files(root, &config.exclude_dir_names)? {
        let mut found: Vec<_> = listed.into_iter().collect();
        found.retain(|path| {
            SCRIPT_PARTS.contains(&ending_of(path))
                && !paths::is_excluded(path, &config.exclude_tracked_dir_names)
                && fs::symlink_metadata(root.join(path)).is_ok_and(|found| found.is_file())
        });
        found
    } else {
        let include = vec![format!("**/*.{{{}}}", SCRIPT_PARTS.join(","))];
        find_files(&Config { include, ..config.clone() })?.paths
    };
    found.retain(|path| ending_of(path) != "mdx" || has_import(config, path));
    found.sort_unstable_by(|a, b| js::compare(a, b));
    Ok(found)
}

fn ending_of(path: &str) -> &str {
    path.rsplit_once('.').map_or("", |(_, ending)| ending)
}

/// An `.mdx` file without one is plain text.
fn has_import(config: &Config, path: &str) -> bool {
    let is_import =
        |line: &str| line.strip_prefix("import").is_some_and(|rest| rest.starts_with(js::is_space));
    fs::read(config.root.join(path)).is_ok_and(|text| {
        // `import` at the end of a line has the line break behind it.
        let text = String::from_utf8_lossy(&text);
        text.split_inclusive(['\n', '\r', '\u{2028}', '\u{2029}']).any(is_import)
    })
}

/// `a, b and c`
fn in_a_row(texts: &[String]) -> String {
    match texts {
        [] => String::new(),
        [one] => one.clone(),
        [first @ .., last] => format!("{} and {last}", first.join(", ")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_ends_with_and() {
        let list =
            |texts: &[&str]| in_a_row(&texts.iter().map(|&text| text.into()).collect::<Vec<_>>());
        assert_eq!(list(&["a"]), "a");
        assert_eq!(list(&["a", "b"]), "a and b");
        assert_eq!(list(&["a", "b", "c"]), "a, b and c");
    }
}
