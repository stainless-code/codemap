//! The version of codemap that a project wants. See `README.md`.

mod archive;
mod cache;
mod download;
mod run;

use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use codemap_project::{PINNED, Refusal, VERSION, paths, state};
use codemap_text::js;
use regex::Regex;
use serde_json::Value;

const FILE: &str = "version";

static EXACT: LazyLock<Regex> = LazyLock::new(|| {
    let more = "[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*";
    Regex::new(&format!(r"^\d+\.\d+\.\d+(?:-{more})?(?:\+{more})?$")).expect("a valid pattern")
});

/// Another version that the project wants, and where it says so.
#[derive(Debug, PartialEq, Eq)]
struct Pin {
    version: String,
    file: PathBuf,
}

/// Comes back if this version is the right one. Otherwise the pinned one runs
/// in its place, with the same arguments.
pub fn follow(root: &Path, state_dir: Option<&str>) -> Result<(), Refusal> {
    // The one that has started this one has looked already.
    if env::var_os(PINNED).is_some() || is_part_of(root) {
        return Ok(());
    }
    let file = state::folder(root, state_dir).join(FILE);
    let Some(pin) = read(file)? else { return Ok(()) };
    if pin.version == VERSION {
        return Ok(());
    }
    let program = cache::find_or_fetch(&pin)?;
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    Err(program.replace_this(&args, root, &pin))
}

fn refuse(reason: impl std::fmt::Display) -> Refusal {
    Refusal(format!("codemap: {reason}"))
}

fn read(file: PathBuf) -> Result<Option<Pin>, Refusal> {
    let text = match fs::read(&file) {
        Ok(text) => String::from_utf8_lossy(&text).into_owned(),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return Ok(None);
        }
        Err(error) => {
            let file = file.display();
            return Err(refuse(format!("could not read the version pin in {file} ({error})")));
        }
    };
    let text = js::trim(&text);
    let version = text.strip_prefix('v').unwrap_or(text);
    if !EXACT.is_match(version) {
        let start = js::stringify(&Value::from(text.chars().take(60).collect::<String>()));
        return Err(refuse(format!(
            "invalid version pin in {}: {start} is not one exact version (expected e.g. 0.12.0)",
            file.display()
        )));
    }
    Ok(Some(Pin { version: version.to_owned(), file }))
}

/// Whether this program is installed in the `node_modules` of the project. Then
/// `package.json` says which version it wants.
fn is_part_of(root: &Path) -> bool {
    let Ok(program) = env::current_exe() else { return false };
    let roots = [root.to_owned(), paths::canonical(root)];
    [program.clone(), paths::canonical(&program)]
        .iter()
        .filter_map(|program| owner_of_modules(program))
        .any(|owner| roots.iter().any(|root| root.starts_with(owner) || owner.starts_with(root)))
}

fn owner_of_modules(program: &Path) -> Option<&Path> {
    let is_modules = |name: &std::ffi::OsStr| {
        name == "node_modules" || cfg!(windows) && name.eq_ignore_ascii_case("node_modules")
    };
    let mut folders = program.ancestors();
    // The topmost one, as with packages in packages.
    let modules = folders.by_ref().filter(|folder| folder.file_name().is_some_and(is_modules));
    modules.last()?.parent()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pin(text: &str) -> Result<Option<String>, String> {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join(FILE);
        fs::write(&file, text).unwrap();
        let named = file.display().to_string();
        read(file)
            .map(|pin| pin.map(|pin| pin.version))
            .map_err(|refusal| refusal.0.replace(&named, "FILE"))
    }

    #[test]
    fn a_pin_is_one_exact_version() {
        for (text, version) in [
            ("0.12.0", "0.12.0"),
            ("  v1.2.3\n", "1.2.3"),
            ("1.0.0-beta.1+build.5", "1.0.0-beta.1+build.5"),
        ] {
            assert_eq!(pin(text), Ok(Some(version.to_owned())), "{text}");
        }
        for text in ["^1.2.3", "latest", "9.9.9\n8.8.8", "../9.9.9", "V9.9.9", "", "1.2.3-", "1.2"]
        {
            assert!(pin(text).is_err(), "{text}");
        }
        let problem = "codemap: invalid version pin in FILE: \"a\\nb\" is not one exact version (expected e.g. 0.12.0)";
        assert_eq!(pin("a\nb\n"), Err(problem.to_owned()));
        assert_eq!(read(PathBuf::from("/nowhere/version")).unwrap(), None);
    }

    #[test]
    fn knows_whose_packages_they_are() {
        let owner = |path| owner_of_modules(Path::new(path));
        assert_eq!(owner("/a/node_modules/x/bin/codemap"), Some(Path::new("/a")));
        assert_eq!(owner("/a/node_modules/.pnpm/x/node_modules/y/codemap"), Some(Path::new("/a")));
        assert_eq!(owner("/usr/bin/codemap"), None);
    }
}
