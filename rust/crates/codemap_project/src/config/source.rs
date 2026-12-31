//! A config file, of the working tree or of another commit.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::{UserConfig, check, text};
use crate::{PINNED, Refusal, paths, program, state};

/// Where settings come from, for the messages.
#[derive(Clone, Copy, Debug)]
pub struct Source<'a> {
    pub file: &'a Path,
    /// Old settings of another commit count as far as they are known today.
    pub commit: Option<&'a str>,
}

impl Source<'_> {
    fn is_json(&self) -> bool {
        self.file.extension().is_some_and(|extension| extension == "json")
    }

    fn name(&self) -> String {
        match self.commit {
            None => format!("Codemap config {}", self.file.display()),
            Some(commit) => format!(
                "Codemap config {} at the base commit {}",
                self.file.file_name().unwrap_or_default().display(),
                commit.get(..10).unwrap_or(commit)
            ),
        }
    }
}

/// `file` is the option `--config`. Without it, the state folder can have one.
pub fn find(state_dir: &Path, file: Option<&Path>) -> Result<Option<PathBuf>, Refusal> {
    let candidates = match file {
        Some(file) => vec![file.to_owned()],
        None => state::CONFIGS.iter().map(|name| state_dir.join(name)).collect(),
    };
    let Some(file) = candidates.into_iter().find(|file| codemap_disk::exists(file)) else {
        return Ok(None);
    };
    if codemap_disk::is_file(&file) {
        return Ok(Some(file));
    }
    Err(Refusal(format!(
        "Codemap config {} isn't a regular file. Delete it, or put a file in its place.",
        file.display()
    )))
}

/// A program can take its settings from other files. Those that it imports by a
/// relative path count too, for whoever notes what the settings depend on. What it
/// reads while it runs, nobody can know.
fn look_at_imports(file: &Path, text: &str) {
    static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
        let import = r#"\b(?:from|import|require)\s*\(?\s*["'](\.{1,2}/[^"'\n]+)["']"#;
        Regex::new(import).expect("a valid pattern")
    });
    /// `./a.js` can be `a.ts`, and `./a` a folder.
    const ENDINGS: [&str; 9] =
        ["", ".ts", ".js", ".mts", ".mjs", ".cjs", ".json", "/index.ts", "/index.js"];
    const MOST: usize = 50;
    let mut seen = vec![file.to_owned()];
    let mut open = vec![(file.to_owned(), text.to_owned())];
    while let Some((file, text)) = open.pop() {
        for import in IMPORT.captures_iter(&text) {
            let path = paths::resolve(file.parent().unwrap_or(&file), &import[1]);
            let path = path.to_string_lossy();
            for start in [Some(&*path), path.strip_suffix(".js")].into_iter().flatten() {
                for ending in ENDINGS {
                    let file = PathBuf::from(format!("{start}{ending}"));
                    if seen.len() < MOST && codemap_disk::is_file(&file) && !seen.contains(&file) {
                        let text = codemap_disk::read_to_string(&file).unwrap_or_default();
                        seen.push(file.clone());
                        open.push((file, text));
                    }
                }
            }
        }
    }
}

impl UserConfig {
    /// Runs the file if its text isn't enough.
    pub fn read(file: &Path, root: &Path, warn: &mut dyn FnMut(&str)) -> Result<Self, Refusal> {
        let source = Source { file, commit: None };
        match Self::read_without_running(file, warn)? {
            Some(settings) => Ok(settings),
            None => Self::run(source, root, warn),
        }
    }

    /// Nothing if the file would have to be run.
    pub fn read_without_running(
        file: &Path,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Option<Self>, Refusal> {
        let bytes = codemap_disk::read(file).map_err(|error| {
            Refusal(format!("Codemap config {} can't be read: {error}", file.display()))
        })?;
        let text = String::from_utf8_lossy(&bytes);
        let settings = Self::from_text(Source { file, commit: None }, &text, warn)?;
        if settings.is_none() && codemap_disk::is_noting() {
            look_at_imports(file, &text);
        }
        Ok(settings)
    }

    /// Nothing if the file would have to be run.
    pub fn from_text(
        source: Source,
        text: &str,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Option<Self>, Refusal> {
        if !source.is_json() {
            let values = text::plain_values(source.file, text);
            return values.map(|values| Self::check(source, values, warn)).transpose();
        }
        let values = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text));
        let values = values.map_err(|error| {
            Refusal(format!(
                "Codemap config {} isn't plain JSON, where comments aren't allowed: {error}",
                source.file.display()
            ))
        })?;
        Self::check(source, values, warn).map(Some)
    }

    /// Lets Node or Bun run a `config.ts` or `config.js` in the folder `here`.
    pub fn run(source: Source, here: &Path, warn: &mut dyn FnMut(&str)) -> Result<Self, Refusal> {
        let values = run(source.file, here).map_err(Refusal)?;
        Self::check(source, values, warn)
    }

    fn check(
        source: Source,
        mut values: Value,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Self, Refusal> {
        if !source.is_json() && !values.is_object() {
            return Err(Refusal(format!(
                r#"Codemap config: {} has no default export. Add one, for example: export default {{ include: ["src/**/*.ts"] }};"#,
                source.file.display()
            )));
        }
        let name = source.name();
        if source.commit.is_some() {
            leave_out_unknown(&name, &mut values, warn);
            return super::parse(&name, values, &mut |_| {});
        }
        super::parse(&name, values, warn)
    }
}

fn leave_out_unknown(name: &str, values: &mut Value, warn: &mut dyn FnMut(&str)) {
    if let Some(values) = values.as_object_mut() {
        values.retain(|key, _| check::REMOVED.iter().all(|(removed, _)| removed != key));
    }
    for (path, keys) in check::unknown_settings(values) {
        let holder = path.iter().try_fold(&mut *values, |value, key| match value {
            Value::Array(items) => items.get_mut(key.parse::<usize>().ok()?),
            value => value.get_mut(key),
        });
        let Some(holder) = holder.and_then(Value::as_object_mut) else { continue };
        for key in keys {
            holder.shift_remove(&key);
            let key = [path.as_slice(), &[key]].concat().join(".");
            warn(&format!("{name}: \"{key}\" is not a setting, so it has no effect."));
        }
    }
}

/// Gets the file and where to write the answer as arguments.
const SCRIPT: &str = r#"import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [file, to] = process.argv.slice(-2);
let answer;
try {
  const { default: exported } = await import(pathToFileURL(file).href);
  answer = { config: typeof exported === "function" ? await exported() : exported };
} catch (error) {
  answer = { error: String(error?.message ?? error) };
}
writeFileSync(to, JSON.stringify(answer));
"#;

/// Older versions of Node can't run TypeScript.
const RUNTIMES: [&str; 2] = ["node", "bun"];

fn run(file: &Path, here: &Path) -> Result<Value, String> {
    let scratch = tempfile::Builder::new().prefix("codemap-config-").tempdir();
    let scratch = scratch.map_err(|error| format!("The config can't be run: {error}"))?;
    let script = scratch.path().join("read-config.mjs");
    let answer = scratch.path().join("config.json");
    fs::write(&script, SCRIPT).map_err(|error| format!("The config can't be run: {error}"))?;
    let mut first = None;
    for runtime in RUNTIMES {
        let ended = program::command(runtime)
            .args([&script, file, &answer])
            .current_dir(here)
            .env_remove(PINNED)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .output();
        let Ok(ended) = ended else { continue };
        let said = fs::read(&answer).ok().and_then(|text| serde_json::from_slice(&text).ok());
        let error = match said {
            Some(Value::Object(mut said)) => match said.get("error") {
                Some(error) => error.as_str().unwrap_or_default().to_owned(),
                // `JSON.stringify` leaves out what is undefined.
                None => return Ok(said.remove("config").unwrap_or_default()),
            },
            _ => match String::from_utf8_lossy(&ended.stderr).trim_ascii() {
                "" => format!("It ended with {}.", ended.status),
                error => error.to_owned(),
            },
        };
        drop(fs::remove_file(&answer));
        first.get_or_insert(error);
    }
    Err(first.unwrap_or_else(|| {
        format!(
            "Codemap config {} has to be run, and neither Node nor Bun is there to do it. Install one of them, write plain values into the config, or use a config.json.",
            file.display()
        )
    }))
}
