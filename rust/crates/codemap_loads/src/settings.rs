//! The texts in a config written as code, each with the settings around it. Nobody
//! runs the config.

use std::sync::LazyLock;

use regex::Regex;

use crate::strings::strings_in;

/// A text such as `./setup.ts`, below `test`, `setupFiles`.
#[derive(Debug)]
pub(crate) struct Setting<'a> {
    pub(crate) text: &'a str,
    /// Where its quote is, in bytes.
    pub(crate) start: usize,
    /// The outermost first. A bracket without a name has an empty one.
    pub(crate) keys: Vec<&'a str>,
}

impl Setting<'_> {
    pub(crate) fn is_below(&self, names: &[&str]) -> bool {
        self.keys.iter().any(|key| names.contains(key))
    }
}

pub(crate) fn settings_in(text: &str) -> Vec<Setting<'_>> {
    // A comment, a key, or what opens, closes and ends a setting.
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"//[^\n]*|/\*(?s:.*?)\*/|([\w$]+)\s*:|[\[\]{}(),;]").expect("a valid pattern")
    });
    let mut settings = Vec::new();
    let mut around: Vec<&str> = Vec::new();
    let (mut key, mut end) = ("", 0);
    for found in strings_in(text) {
        for token in TOKEN.captures_iter(&text[end..found.start]) {
            if let Some(name) = token.get(1) {
                key = name.as_str();
                continue;
            }
            match &token[0] {
                "{" | "[" | "(" => around.push(std::mem::take(&mut key)),
                "}" | "]" | ")" => {
                    around.pop();
                    key = "";
                }
                "," | ";" => key = "",
                _ => {}
            }
        }
        end = found.start + found.text.len() + 2;
        if text[end..].trim_ascii_start().starts_with(':') {
            key = found.text;
            continue;
        }
        let mut keys = around.clone();
        keys.push(key);
        settings.push(Setting { text: found.text, start: found.start, keys });
    }
    settings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_knows_the_settings_around_it() {
        let config = r#"import { a } from "./a";
            export default { test: {
              include: ["src/b.ts"], // "src/c.ts": {
              setupFiles: [a, "./d.ts", "./e.ts"],
              coverage: { exclude: [...others, "src/f.ts"], "provider": "v8" },
              "globalSetup": "./h.ts",
              alias: { "@x": "./i.ts", y: "./j.ts" },
            } };"#;
        let found = settings_in(config);
        let found: Vec<String> =
            found.iter().map(|one| format!("{} {}", one.keys.join("."), one.text)).collect();
        let expected = [
            " ./a",
            ".test.include. src/b.ts",
            ".test.setupFiles. ./d.ts",
            ".test.setupFiles. ./e.ts",
            ".test.coverage.exclude. src/f.ts",
            ".test.coverage.provider v8",
            ".test.globalSetup ./h.ts",
            ".test.alias.@x ./i.ts",
            ".test.alias.y ./j.ts",
        ];
        assert_eq!(found, expected);
    }
}
