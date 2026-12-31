//! Names of packages in the text of a config, a script or a stylesheet.

use std::sync::LazyLock;

use codemap_text::js;
use indexmap::IndexMap;
use regress::Regex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

use super::ManifestFile;
use super::commands::{command_places, command_places_in_yaml, without_comments};
use super::config_files::{is_config_name, is_script, is_yaml_with_scripts};
use crate::json::{is_line_break, quoted};
use crate::paths::{ends_with_one, name_of};
use crate::pattern::pattern;
use crate::specifier::package_name;

/// Fields that name packages without using them.
const FIELDS_WITHOUT_USE: [&str; 35] = [
    "name",
    "version",
    "description",
    "keywords",
    "author",
    "contributors",
    "license",
    "homepage",
    "repository",
    "bugs",
    "funding",
    "engines",
    "packageManager",
    "files",
    "main",
    "module",
    "types",
    "typings",
    "exports",
    "bin",
    "workspaces",
    "catalog",
    "catalogs",
    "publishConfig",
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
    "peerDependenciesMeta",
    "dependenciesMeta",
    "bundledDependencies",
    "bundleDependencies",
    "resolutions",
    "overrides",
    "pnpm",
];

const CODE: [&str; 12] = [
    ".js", ".jsx", ".ts", ".tsx", ".cjs", ".cjsx", ".cts", ".ctsx", ".mjs", ".mjsx", ".mts",
    ".mtsx",
];

static CSS_PLUGIN: LazyLock<Regex> =
    LazyLock::new(|| pattern(r#"@plugin\s+(?:"([^"\n]+)"|'([^'\n]+)')"#, ""));
static TOOL_IN_FILE_NAME: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"^\.?([\w-]+?)(?:rc(?:\.\w+)*|[.-]config(?:\.\w+)*|\.(?:json|ya?ml|toml))$", "")
});
/// <https://eslint.org/docs/v8.x/use/configure/plugins#naming-convention>
static PLUGIN: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^(?:(@[^/]+)\/)?([a-z\d]+)-[a-z\d]+(?:-(.+))?$", ""));

/// `@types/a__b` declares the types of `@a/b`.
pub fn imported_name(name: &str) -> String {
    if name == "bun-types" {
        return "bun".to_owned();
    }
    let Some(typed) = name.strip_prefix("@types/") else {
        return name.to_owned();
    };
    match typed.find('_') {
        Some(at) if at > 0 && typed[at..].starts_with("__") => {
            format!("@{}/{}", &typed[..at], &typed[at + 2..])
        }
        _ => typed.to_owned(),
    }
}

/// `eslint:react` for `eslint-plugin-react`.
pub(super) fn short_name(name: &str) -> Option<String> {
    let found = PLUGIN.find(name)?;
    let part = |group| found.group(group).map(|part| &name[part]);
    let short: Vec<&str> = [part(1), part(3)].into_iter().flatten().collect();
    (!short.is_empty()).then(|| format!("{}:{}", part(2).unwrap_or_default(), short.join("/")))
}

/// The words that stand for a declared package.
#[derive(Default)]
pub(super) struct SoughtNames {
    /// The packages of a word, and whether it is a command of each.
    packages: FxHashMap<String, IndexMap<String, bool>>,
}

pub(super) struct Mention<'a> {
    pub(super) word: &'a str,
    pub(super) line: Option<u32>,
    /// It can also mean something else.
    pub(super) is_possible: bool,
}

impl SoughtNames {
    /// `commands` is `None` if nobody knows them.
    pub(super) fn add(
        &mut self,
        package: &str,
        imported_as: &str,
        short_name: Option<&str>,
        commands: Option<&[String]>,
    ) {
        let mut add = |word: &str, can_be_run: bool| {
            let packages = self.packages.entry(word.to_owned()).or_default();
            *packages.entry(package.to_owned()).or_default() |= can_be_run;
        };
        add(imported_as, false);
        add(package, commands.is_none_or(|commands| !commands.is_empty()));
        if let Some(short_name) = short_name {
            add(short_name, false);
        }
        for command in commands.unwrap_or_default() {
            add(command, true);
        }
    }

    /// One mention for each package: the first certain one, else the first.
    pub(super) fn mentions<'a>(&'a self, names: &'a FoundNames) -> FxHashMap<&'a str, Mention<'a>> {
        let mut mentions: FxHashMap<&str, Mention> = FxHashMap::default();
        for (word, FoundName { line, place }) in names {
            for (package, can_be_run) in self.packages.get(word).into_iter().flatten() {
                let is_possible = match place {
                    Place::Setting => false,
                    Place::Command => !can_be_run,
                    Place::OtherText => true,
                };
                let known = mentions.get(package.as_str());
                if known.is_none_or(|known| known.is_possible && !is_possible) {
                    mentions.insert(package, Mention { word, line: *line, is_possible });
                }
            }
        }
        mentions
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Place {
    Setting,
    Command,
    OtherText,
}

pub(super) struct FoundName {
    line: Option<u32>,
    place: Place,
}

/// In the order in which they were found.
pub(super) type FoundNames = IndexMap<String, FoundName>;

/// How the words of a text are meant.
#[derive(Clone, Copy, Default)]
struct Meaning<'a> {
    /// `eslint` in `.eslintrc`: `react` can mean `eslint-plugin-react`.
    tool: Option<&'a str>,
    commands: Option<&'a FxHashSet<usize>>,
}

pub(super) fn names_in_file(path: &str, text: &str, sought: &SoughtNames) -> FoundNames {
    let mut found = FoundNames::new();
    let name = name_of(path);
    let is_json = ends_with_one(name, &[".json"]);
    let tool = if is_config_name(name) || is_json { tool_of(name) } else { None };
    let commands = if is_script(path) {
        Some(command_places(text))
    } else if is_yaml_with_scripts(path) {
        Some(command_places_in_yaml(text))
    } else {
        None
    };
    let meaning = Meaning { tool, commands: commands.as_ref() };
    let mut lines = LineCounter::of(text);
    let mut add = |part: &str, start: usize| {
        add_names(&mut found, sought, part, meaning, |place| Some(lines.line_at(start + place)));
    };
    let is_code = ends_with_one(name, &CODE);
    if ends_with_one(name, &[".css"]) {
        for plugin in CSS_PLUGIN.find_iter(text) {
            let part = plugin.group(1).or_else(|| plugin.group(2));
            add(part.map_or("", |part| &text[part]), plugin.start());
        }
    } else if is_code && !is_config_name(name) {
        for (part, start) in strings_in(text, false) {
            if !part.contains(js::is_space) {
                add(part, start);
            }
        }
    } else if is_code || is_json {
        for (part, start) in strings_in(text, true) {
            add(runner_and_command(part), start);
        }
    } else {
        add(&without_comments(text), 0);
    }
    let named_after = if name.starts_with("tsconfig.") {
        Some("typescript")
    } else {
        TOOL_IN_FILE_NAME.find(name).and_then(|tool| tool.group(1)).map(|tool| &name[tool])
    };
    if let Some(tool) = named_after
        && sought.packages.contains_key(tool)
        && !found.contains_key(tool)
    {
        found.insert(tool.to_owned(), FoundName { line: None, place: Place::Setting });
    }
    found
}

pub(super) fn names_in_manifest(manifest: &ManifestFile, sought: &SoughtNames) -> FoundNames {
    let mut found = FoundNames::new();
    let ManifestFile { text, fields, .. } = manifest;
    for (field, value) in fields {
        let field = field.as_str();
        if FIELDS_WITHOUT_USE.contains(&field) {
            continue;
        }
        let mut lines = LineCounter::of(text);
        let mut from = find_field(text, field, value);
        let mut add = |string: &str, part: &str, meaning: Meaning| {
            let at = text[from..].find(&quoted(string)).map(|at| from + at);
            from = at.unwrap_or(from);
            add_names(&mut found, sought, part, meaning, |_| at.map(|at| lines.line_at(at)));
        };
        if matches!(field, "scripts" | "tasks") {
            let scripts = value.as_object().into_iter().flat_map(|scripts| scripts.values());
            for script in scripts.flat_map(strings_and_keys) {
                let commands = command_places(script);
                add(script, script, Meaning { tool: None, commands: Some(&commands) });
            }
            continue;
        }
        let meaning = Meaning { tool: tool_of(field), commands: None };
        for string in strings_and_keys(value) {
            add(string, runner_and_command(string), meaning);
        }
    }
    found
}

/// The key of the field itself, not of one with the same name further inside.
fn find_field(text: &str, field: &str, value: &Value) -> usize {
    let key = quoted(field);
    let opening = match value {
        Value::String(value) => quoted(value),
        Value::Array(_) => "[".to_owned(),
        _ => "{".to_owned(),
    };
    let is_field = |at: &usize| {
        let rest = &text[at + key.len()..];
        let rest = &rest[js::spaces(rest)..];
        let value = rest.strip_prefix(':').map(|value| &value[js::spaces(value)..]);
        value.is_some_and(|value| value.starts_with(&opening))
    };
    let mut places = text.match_indices(&key).map(|(at, _)| at);
    places.find(is_field).unwrap_or(0)
}

fn strings_and_keys(value: &Value) -> Vec<&str> {
    match value {
        Value::String(text) => vec![text],
        Value::Array(items) => items.iter().flat_map(strings_and_keys).collect(),
        Value::Object(fields) => fields
            .iter()
            .flat_map(|(key, value)| std::iter::once(key.as_str()).chain(strings_and_keys(value)))
            .collect(),
        _ => Vec::new(),
    }
}

fn add_names(
    found: &mut FoundNames,
    sought: &SoughtNames,
    part: &str,
    Meaning { tool, commands }: Meaning,
    mut line_of: impl FnMut(usize) -> Option<u32>,
) {
    let mut add = |name: &str, at: usize| {
        if !sought.packages.contains_key(name) {
            return;
        }
        let place = match commands {
            None => Place::Setting,
            Some(commands) if commands.contains(&at) => Place::Command,
            Some(_) => Place::OtherText,
        };
        let known = found.get(name).map(|known| known.place);
        if known.is_none_or(|known| known == Place::OtherText && place != known) {
            found.insert(name.to_owned(), FoundName { line: line_of(at), place });
        }
    };
    for (word, at) in words_in(part) {
        let name = package_name_in(word);
        let is_absolute = part[..at].ends_with('/') && !word.contains("node_modules/");
        if !is_package_or_scope(name)
            || part[at + word.len()..].starts_with("://")
            || (commands.is_some() && is_absolute)
        {
            continue;
        }
        add(name, at);
        let Some(tool) = tool else {
            continue;
        };
        add(&format!("{tool}:{name}"), at);
        if name.starts_with('@') {
            let scope = name.split('/').next().unwrap_or(name);
            add(&format!("{tool}:{scope}"), at);
        }
    }
}

/// `/@?[\w.][\w./@-]*/g`
fn words_in(text: &str) -> impl Iterator<Item = (&str, usize)> {
    let bytes = text.as_bytes();
    let is_start = |byte: u8| js::is_word(byte) || byte == b'.';
    let is_part = move |byte: u8| is_start(byte) || matches!(byte, b'/' | b'@' | b'-');
    let mut next = 0;
    std::iter::from_fn(move || {
        while next < bytes.len() {
            let at = next;
            let name = at + usize::from(bytes[at] == b'@');
            if !bytes.get(name).copied().is_some_and(is_start) {
                next += 1;
                continue;
            }
            let length = bytes[name..].iter().take_while(|byte| is_part(**byte)).count();
            next = name + length;
            return Some((&text[at..next], at));
        }
        None
    })
}

/// `eslint` of `./node_modules/.bin/eslint`, `@a/b` of `@a/b@1.0.0/c`.
fn package_name_in(word: &str) -> &str {
    let installed = word.rfind("node_modules/").map(|at| &word[at + "node_modules/".len()..]);
    let path = installed.map_or(word, |path| path.strip_prefix(".bin/").unwrap_or(path));
    let name = package_name(path);
    let version = name.bytes().skip(1).position(|byte| byte == b'@');
    version.map_or(name, |at| &name[..=at])
}

fn is_package_or_scope(name: &str) -> bool {
    let is_name_part = |byte: u8| js::is_word(byte) || matches!(byte, b'.' | b'-');
    let is_name = |name: &str| {
        name.starts_with(|first: char| first.is_ascii_alphanumeric())
            && name.bytes().all(is_name_part)
            && name.bytes().any(|byte| byte.is_ascii_alphabetic())
    };
    let is_scope = |scope: &str| {
        !scope.is_empty() && scope.bytes().all(|byte| is_name_part(byte) || byte == b'~')
    };
    match name.strip_prefix('@').map(|scoped| (scoped, scoped.split_once('/'))) {
        None => is_name(name),
        Some((scope, None)) => is_scope(scope),
        Some((_, Some((scope, name)))) => is_scope(scope) && is_name(name),
    }
}

/// `/^\.?(?!config\b)([a-z\d]+?)(?:rc(?![a-z])|[^a-z\d]|$)/`
fn tool_of(name: &str) -> Option<&str> {
    let name = name.strip_prefix('.').unwrap_or(name);
    let is_word = |byte: Option<&u8>| byte.is_some_and(|byte| js::is_word(*byte));
    if name.starts_with("config") && !is_word(name.as_bytes().get("config".len())) {
        return None;
    }
    let is_part = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    let length = name.bytes().take_while(|byte| is_part(byte)).count();
    let is_before_rc = |at: &usize| {
        let after = name.as_bytes().get(at + 2);
        name[*at..].starts_with("rc") && !after.is_some_and(u8::is_ascii_lowercase)
    };
    let end = (1..length).find(is_before_rc).unwrap_or(length);
    (end > 0).then(|| &name[..end])
}

/// `npx eslint` of `npx eslint .`, with the spaces before it.
fn runner_and_command(text: &str) -> &str {
    let word_from = |start: usize| {
        let word = start + js::spaces(&text[start..]);
        let end = text[word..].find(js::is_space).map_or(text.len(), |length| word + length);
        (end > word).then_some(end)
    };
    let Some(runner) = word_from(0) else {
        return "";
    };
    &text[..word_from(runner).unwrap_or(runner)]
}

/// All strings on one line, without their quotes, and where each begins with
/// them. With `keys` also the names before a `:`.
fn strings_in(text: &str, keys: bool) -> Vec<(&str, usize)> {
    let bytes = text.as_bytes();
    let is_word = |byte: u8| js::is_word(byte) || byte == b'$';
    let mut strings = Vec::new();
    let mut at = 0;
    while let Some(byte) = bytes.get(at).copied() {
        if matches!(byte, b'"' | b'\'' | b'`') {
            if let Some(length) = string_length(&text[at..]) {
                strings.push((&text[at + 1..at + length - 1], at));
                at += length;
                continue;
            }
        } else if keys && is_word(byte) {
            let length = bytes[at..].iter().take_while(|byte| is_word(**byte)).count();
            let word = &text[at..at + length];
            let rest = &text[at + length..];
            if rest[js::spaces(rest)..].starts_with(':') {
                strings.push((word, at));
            }
            at += length;
            continue;
        }
        at += 1;
    }
    strings
}

/// With both quotes. `None` if the line ends first.
fn string_length(text: &str) -> Option<usize> {
    let mut chars = text.char_indices();
    let (_, quote) = chars.next()?;
    while let Some((at, c)) = chars.next() {
        match c {
            '\n' => return None,
            '\\' => {
                chars.next().filter(|(_, escaped)| !is_line_break(*escaped))?;
            }
            _ if c == quote => return Some(at + 1),
            _ => {}
        }
    }
    None
}

/// Only goes forward: a place before the last one gets the line of the last one.
struct LineCounter<'a> {
    breaks: std::iter::Peekable<std::str::MatchIndices<'a, char>>,
    line: u32,
}

impl<'a> LineCounter<'a> {
    fn of(text: &'a str) -> Self {
        Self { breaks: text.match_indices('\n').peekable(), line: 1 }
    }

    fn line_at(&mut self, place: usize) -> u32 {
        while self.breaks.next_if(|(at, _)| *at < place).is_some() {
            self.line += 1;
        }
        self.line
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_named_after_its_tool() {
        for (name, tool) in [
            (".eslintrc.json", Some("eslint")),
            ("eslint.config.js", Some("eslint")),
            ("babel.config.js", Some("babel")),
            ("config.json", None),
            ("configs.json", Some("configs")),
            ("rc", Some("rc")),
            ("arch", Some("arch")),
            ("babelConfig", Some("babel")),
            ("Jest", None),
        ] {
            assert_eq!(tool_of(name), tool, "{name}");
        }
    }

    #[test]
    fn names_of_packages_have_other_forms() {
        assert_eq!(imported_name("@types/babel__core"), "@babel/core");
        assert_eq!(imported_name("@types/a_b__c"), "a_b__c");
        assert_eq!(short_name("eslint-plugin-react").as_deref(), Some("eslint:react"));
        assert_eq!(short_name("@a/eslint-plugin").as_deref(), Some("eslint:@a"));
        assert_eq!(short_name("eslint-plugin"), None);
        assert_eq!(package_name_in("./node_modules/.bin/eslint"), "eslint");
        assert_eq!(package_name_in("@a/b@1/c"), "@a/b");
        assert_eq!(package_name_in("a@b"), "a");
    }

    #[test]
    fn a_string_ends_on_its_line() {
        let text = "a: 'b\\'c', d$ : \"e\nf\", `é`";
        assert_eq!(strings_in(text, true), [("a", 0), ("b\\'c", 3), ("d$", 11), ("é", 23)]);
        assert_eq!(strings_in(text, false).len(), 2);
    }
    /// Such as a picture in a setting.
    #[test]
    fn a_name_is_found_after_a_very_long_word() {
        const LENGTH: usize = 5_000_000;
        let mut sought = SoughtNames::default();
        sought.add("zod", "zod", None, None);
        for (before, word, after) in [("\"", "x", "\""), ("", "ab12", "")] {
            let word = word.repeat(LENGTH / word.len());
            let text = format!(r#"{{ "a": {before}{word}{after}, "plugins": ["zod"] }}"#);
            let found = names_in_file("tool.config.json", &text, &sought);
            assert_eq!(found.keys().collect::<Vec<_>>(), ["zod"]);
        }
    }
}
