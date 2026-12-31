//! Files in which a project tells its linter that unused imports may stay:
//! `per-file-ignores` of Ruff and Flake8.

use std::path::Path;

use toml::{Table, Value};

use super::around;
use crate::paths::name_of;

/// Settings beside the manifests that only linters read.
const LINTERS: [&str; 3] = ["ruff.toml", ".ruff.toml", ".flake8"];

/// A pattern for `GLOB`, for paths that begin with `/`, and the file that has it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeptImports {
    pub pattern: String,
    pub said_in: String,
}

/// `manifests` are those of Python.
pub fn find_kept_imports(root: &Path, manifests: &[String]) -> Vec<KeptImports> {
    let mut folders: Vec<&str> = manifests.iter().map(|path| around(path)).collect();
    folders.push("");
    folders.sort_unstable();
    folders.dedup();
    let others = folders.iter().flat_map(|folder| {
        LINTERS.iter().map(move |name| match *folder {
            "" => (*name).to_owned(),
            folder => format!("{folder}/{name}"),
        })
    });
    let mut kept = Vec::new();
    for path in manifests.iter().cloned().chain(others) {
        let Ok(text) = codemap_disk::read_to_string(&root.join(&path)) else { continue };
        for pattern in patterns_in(name_of(&path), &text) {
            let pattern = pattern_from(around(&path), &pattern);
            kept.push(KeptImports { pattern, said_in: path.clone() });
        }
    }
    kept
}

/// The patterns with a rule that means unused imports.
fn patterns_in(name: &str, text: &str) -> Vec<String> {
    let is_kept = |codes: &mut dyn Iterator<Item = &str>| {
        let mut codes = codes.map(str::trim_ascii);
        codes.any(|code| matches!(code, "ALL" | "F" | "F4" | "F40" | "F401"))
    };
    let ending = name.rsplit_once('.').map_or("", |(_, ending)| ending);
    if ending == "toml" {
        let Ok(table) = text.parse::<Table>() else { return Vec::new() };
        let of_ruff = match name {
            "pyproject.toml" => table.get("tool").and_then(|tool| tool.get("ruff")).cloned(),
            _ => Some(Value::Table(table)),
        };
        let Some(ruff) = of_ruff else { return Vec::new() };
        let places = [ruff.get("lint"), Some(&ruff)].into_iter().flatten();
        let tables = places.flat_map(|place| {
            ["per-file-ignores", "extend-per-file-ignores"].map(|key| place.get(key))
        });
        let entries = tables.flatten().filter_map(Value::as_table).flatten();
        let entries = entries.filter(|(_, codes)| {
            let codes = codes.as_array().into_iter().flatten();
            is_kept(&mut codes.filter_map(Value::as_str))
        });
        return entries.map(|(pattern, _)| pattern.clone()).collect();
    }
    let mut patterns = Vec::new();
    let mut is_inside = false;
    for line in text.split(['\n', '\r']).filter(|line| !line.trim_ascii().starts_with('#')) {
        let mut rest = line;
        if let Some(value) =
            line.strip_prefix("per-file-ignores").or_else(|| line.strip_prefix("per_file_ignores"))
        {
            is_inside = true;
            rest = value.trim_ascii_start().trim_start_matches(['=', ':']);
        } else if !line.starts_with([' ', '\t']) {
            is_inside = false;
        }
        if is_inside
            && let Some((files, codes)) = rest.split_once(':')
            && is_kept(&mut codes.split([',', ' ']))
        {
            patterns.extend(files.split(',').map(|file| file.trim_ascii().to_owned()));
        }
    }
    patterns
}

/// `*/shop/tests/*` for `tests/**` in `shop/ruff.toml`. A name alone means every folder.
fn pattern_from(folder: &str, written: &str) -> String {
    let start = if folder.is_empty() { String::new() } else { format!("/{folder}") };
    let path = written.trim_start_matches("./").replace("**/", "*").replace("**", "*");
    if written.contains('/') { format!("{start}/{path}") } else { format!("{start}/*{path}") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linters_say_which_imports_may_stay() {
        let ruff = "[tool.ruff.lint.per-file-ignores]\n\"src/compat.py\" = [\"E402\", \"F401\"]\n\"docs/*\" = [\"E501\"]\n";
        assert_eq!(patterns_in("pyproject.toml", ruff), ["src/compat.py"]);
        let own = "lint.extend-per-file-ignores.\"tests/**\" = ['ALL']\n";
        assert_eq!(patterns_in("ruff.toml", own), ["tests/**"]);
        let flake8 = "[flake8]\nper-file-ignores =\n    # why\n    a.py, b/*.py: E501, F401\n    c.py:E1\nmax = 1\n    d.py:F401\n";
        assert_eq!(patterns_in(".flake8", flake8), ["a.py", "b/*.py"]);
        assert_eq!(patterns_in("tox.ini", "[flake8]\nper-file-ignores = a.py:F4\n"), ["a.py"]);
    }

    #[test]
    fn a_pattern_counts_from_the_folder_of_its_file() {
        assert_eq!(pattern_from("", "src/compat.py"), "/src/compat.py");
        assert_eq!(pattern_from("api", "tests/**/*.py"), "/api/tests/*.py");
        assert_eq!(pattern_from("api", "conf.py"), "/api/*conf.py");
    }
}
