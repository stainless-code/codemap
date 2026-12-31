//! What the config of a test runner names: files that it loads for every test,
//! and other names for files.

use std::sync::LazyLock;

use regex::Regex;

use crate::settings::{Setting, settings_in};
use crate::{Kind, Lines, Load, name_of};

/// Such as `vitest.config.mts` or `jest.config.js`.
const CONFIGS: [&str; 8] = [
    "vitest.config.",
    "vitest.workspace.",
    "vite.config.",
    "jest.config.",
    "jest.preset.",
    "karma.conf.",
    "ava.config.",
    ".mocharc.",
];
/// Settings that name files or packages.
const LOADING: &str = r"\b(setupFiles\w*|globalSetup|globalTeardown|testEnvironment|snapshotSerializers)\s*:\s*([^\n,]*)";
/// Settings that choose files, and load none.
pub(crate) const CHOICES: [&str; 15] = [
    "thresholds",
    "include",
    "exclude",
    "includeSource",
    "testMatch",
    "testRegex",
    "testPathIgnorePatterns",
    "collectCoverageFrom",
    "coveragePathIgnorePatterns",
    "modulePathIgnorePatterns",
    "watchPathIgnorePatterns",
    "transformIgnorePatterns",
    "forceRerunTriggers",
    "spec",
    "files",
];
/// Settings that give a name to a file. Only an import of the name loads it.
pub(crate) const ALIASES: [&str; 2] = ["alias", "moduleNameMapper"];

/// Not the `package.json`, which can hold settings of a test runner too.
pub fn is_config(path: &str) -> bool {
    CONFIGS.iter().any(|start| name_of(path).starts_with(start))
}

/// Also for a file that a config imports.
pub fn loads_of_config(path: &str, source: &str) -> Vec<Load> {
    if [".yml", ".yaml"].iter().any(|ending| path.ends_with(ending)) {
        let words = source.split_ascii_whitespace();
        let words = words.map(|word| word.trim_matches(['"', '\'', ',']));
        return words.filter(|word| may_be_file(word)).map(setup).collect();
    }
    let mut lines = Lines::of(source);
    let settings = settings_in(source);
    let loads = settings.iter().filter_map(|setting| {
        let load = load_of(setting)?;
        Some(Load { line: Some(lines.line_of(setting.start)), ..load })
    });
    loads.chain(unknown(source)).collect()
}

fn load_of(setting: &Setting) -> Option<Load> {
    if setting.is_below(&ALIASES[..1]) {
        let name = setting.keys.last().filter(|name| !name.is_empty())?;
        return setting.text.contains('/').then(|| Load {
            kind: Kind::Alias,
            name: Some((*name).to_owned()),
            target: setting.text.to_owned(),
            condition: None,
            line: None,
        });
    }
    let is_load =
        !setting.is_below(&ALIASES) && !setting.is_below(&CHOICES) && may_be_file(setting.text);
    is_load.then(|| setup(setting.text))
}

pub(crate) fn setup(target: &str) -> Load {
    Load { kind: Kind::Setup, name: None, target: target.to_owned(), condition: None, line: None }
}

pub(crate) fn may_be_file(text: &str) -> bool {
    text.contains(['.', '/']) && !text.contains('*')
}

/// The first setting of which only running the config tells what it names.
fn unknown(source: &str) -> Option<Load> {
    static VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(LOADING).expect("a valid pattern"));
    let setting = VALUE.captures_iter(source).find(|found| {
        let value = found[2].trim_ascii();
        let is_list = value.starts_with('[');
        let is_name = value.trim_end_matches(['}', ' ', ';', ')']);
        let is_declared = || {
            ["const", "let", "var"].iter().any(|kind| source.contains(&format!("{kind} {is_name}")))
        };
        let is_plain = value.contains(['"', '\'', '`'])
            || is_list
            || value.is_empty()
            || ["undefined", "null", "true", "false"].contains(&is_name);
        !is_plain && !is_declared()
    })?;
    Some(Load {
        kind: Kind::Unknown,
        name: Some(setting[1].to_owned()),
        target: setting[2].trim_ascii().to_owned(),
        condition: None,
        line: Some(Lines::of(source).line_of(setting.get(0)?.start())),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(path: &str, source: &str) -> Vec<String> {
        let describe = |load: Load| {
            let name = load.name.map_or_else(String::new, |name| format!("{name} = "));
            let line = load.line.map_or_else(String::new, |line| format!(":{line}"));
            format!("{}{line} {name}{}", load.kind.as_str(), load.target)
        };
        loads_of_config(path, source).into_iter().map(describe).collect()
    }

    #[test]
    fn a_config_names_what_it_loads() {
        let config = r#"import { a } from "./a";
            export default { test: {
              include: ["src/b.ts"],
              setupFiles: [a, "./c.ts"],
              environment: "jsdom",
              globalSetup: findSetup(),
              alias: { "@": "./src", "x": "y" },
              moduleNameMapper: { "^z$": "./z.ts" },
            } };"#;
        let expected = [
            "setup:1 ./a",
            "setup:4 ./c.ts",
            "alias:7 @ = ./src",
            "unknown:6 globalSetup = findSetup()",
        ];
        assert_eq!(found("vitest.config.ts", config), expected);
        let words = "require:\n  - ./a.js\n  - 'ts-node/register'\nspec: test/**/*.js\nui: bdd\n";
        assert_eq!(found(".mocharc.yml", words), ["setup ./a.js", "setup ts-node/register"]);
    }

    #[test]
    fn a_name_with_a_value_in_the_file_is_known() {
        for (value, is_known) in [
            ("setup", false),
            ("[...all]", true),
            ("undefined", true),
            ("'./a.ts'", true),
            // It ends at the comma.
            ("join(here, './a.ts')", false),
        ] {
            let source = format!("x({{ globalSetup: {value} }})");
            assert_eq!(unknown(&source).is_none(), is_known, "{source}");
        }
        assert_eq!(unknown("const setup = './a';\nx({ globalSetup: setup })"), None);
    }
}
