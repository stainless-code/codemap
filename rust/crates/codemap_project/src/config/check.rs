//! Checks the settings, with the messages of the TypeScript version.

use codemap_text::{did_you_mean, js};
use fancy_regex::Regex;
use rustc_hash::FxHashMap;
use serde_json::{Map, Value, json};

pub(crate) const REMOVED: [(&str, &str); 2] = [
    (
        "fts5",
        "`codemap search <text>` finds a text in the files as they are now, so the index no longer stores them",
    ),
    ("synthesis", "Codemap no longer guesses calls, because no command and no recipe used them"),
];

/// Look at a value as a whole, if nothing in it is wrong.
type ThenList = fn(&[Value], &mut Problems);
type ThenFields = fn(&Map<String, Value>, &mut Problems);

/// What a setting can be.
enum Kind {
    Text,
    /// A text with at least one character.
    Name,
    /// The same, and spaces around it don't count.
    TrimmedName,
    TextOrNull,
    Bool,
    Number(Limits),
    Choice(&'static [&'static str]),
    Exactly(&'static str),
    List {
        of: &'static Self,
        may_be_empty: bool,
        then: Option<ThenList>,
    },
    Fields {
        of: &'static [Field],
        then: Option<ThenFields>,
    },
    /// Any names, each with a text, a number, or a yes or no.
    Params,
    Rule,
}

struct Limits {
    is_whole: bool,
    above: Option<f64>,
    from: Option<f64>,
    to: Option<f64>,
}

struct Field {
    name: &'static str,
    /// For the published types.
    about: &'static str,
    kind: Kind,
    is_required: bool,
}

const fn required(name: &'static str, about: &'static str, kind: Kind) -> Field {
    Field { name, about, kind, is_required: true }
}

const fn optional(name: &'static str, about: &'static str, kind: Kind) -> Field {
    Field { name, about, kind, is_required: false }
}

const fn list(of: &'static Kind) -> Kind {
    Kind::List { of, may_be_empty: true, then: None }
}

const fn fields(of: &'static [Field]) -> Kind {
    Kind::Fields { of, then: None }
}

/// Not documented until version 1, so no message and no published type names it.
const PREVIEWS: [&str; 2] = ["rust", "moreLanguages"];

const SAFE: f64 = 9_007_199_254_740_991.0;
const ANY_NUMBER: Limits = Limits { is_whole: false, above: None, from: None, to: None };

const SETTINGS: &[Field] = &[
    optional(
        "gates",
        "Limits that `codemap gate` checks. Each is a recipe or a query whose rows are counted.",
        Kind::List {
            of: &Kind::Fields {
                of: &[
                    required(
                        "name",
                        "Its name in the answer. Each gate has another one.",
                        Kind::TrimmedName,
                    ),
                    optional(
                        "recipe",
                        "The recipe that it asks. Either this or `sql`.",
                        Kind::TrimmedName,
                    ),
                    optional("params", "Values for the parameters of the recipe.", Kind::Params),
                    optional(
                        "sql",
                        "The query that it asks. Either this or `recipe`.",
                        Kind::TrimmedName,
                    ),
                    optional(
                        "scope",
                        "Which rows count: all, those that are not in the base, or those in changed files. Default: `all`.",
                        Kind::Choice(&["all", "introduced", "changed"]),
                    ),
                    optional(
                        "max",
                        "How many rows are fine. Default: 0.",
                        Kind::Number(Limits { is_whole: true, from: Some(0.0), ..ANY_NUMBER }),
                    ),
                    required(
                        "level",
                        "Only an `error` makes the command fail.",
                        Kind::Choice(&["error", "warning", "note"]),
                    ),
                    optional("message", "What to do when it fails.", Kind::Text),
                ],
                then: Some(check_gate),
            },
            may_be_empty: true,
            then: Some(check_gate_names),
        },
    ),
    optional("root", "The project folder. Default: found by codemap.", Kind::Text),
    optional("databasePath", "Where the index is. Default: `.codemap/index.db`.", Kind::Text),
    optional(
        "include",
        "Patterns of the files to read, from the project folder. They replace the default ones.",
        list(&Kind::Text),
    ),
    optional(
        "excludeDirNames",
        "Names of folders to leave out, also when Git tracks their files. They replace the default ones.",
        list(&Kind::Text),
    ),
    optional(
        "skipBundledFiles",
        "Leaves out minified code and bundled tools. Default: `true`.",
        Kind::Bool,
    ),
    optional(
        "tsconfigPath",
        "One `tsconfig.json` for the imports of all files, or `null` for no aliases. Default: the nearest one of each file.",
        Kind::TextOrNull,
    ),
    optional(
        "clones",
        "Finds copied code.",
        fields(&[
            optional(
                "enabled",
                "Default: `false`, because the index gets larger and each update takes longer.",
                Kind::Bool,
            ),
            optional(
                "minTokens",
                "The shortest copy, in words and signs of the code. Default: 40.",
                Kind::Number(Limits { is_whole: true, from: Some(1.0), ..ANY_NUMBER }),
            ),
            optional("mode", "There is no other one yet.", Kind::Exactly("strict")),
        ]),
    ),
    optional("autoIndex", "Updates the index before each answer. Default: `true`.", Kind::Bool),
    optional(
        "watchSyncTimeoutMs",
        "How long an answer waits for an update that is running, in milliseconds. Default: 30000.",
        Kind::Number(Limits {
            is_whole: true,
            above: Some(0.0),
            from: None,
            to: Some(2_147_483_647.0),
        }),
    ),
    optional(
        "recipeRecency",
        "Remembers in the index when each recipe ran. Default: `true`.",
        Kind::Bool,
    ),
    optional("python", "Reads Python files. Default: `true`.", Kind::Bool),
    optional("go", "Reads Go files. Default: `true`.", Kind::Bool),
    optional(PREVIEWS[0], "Reads Rust files too.", Kind::Bool),
    optional(PREVIEWS[1], "Reads Java files too.", Kind::Bool),
    optional(
        "testReads",
        "Tests that read files instead of importing them, for `codemap affected`.",
        list(&Kind::Fields {
            of: &[
                required("test", "The test file, from the project folder.", Kind::Name),
                required(
                    "globs",
                    "Patterns of the files that it reads. `*` matches `/` too.",
                    Kind::List { of: &Kind::Name, may_be_empty: false, then: None },
                ),
            ],
            then: Some(check_test_reads),
        }),
    ),
    optional(
        "entryFiles",
        "Patterns of files that something loads without an import, such as a framework. `*` matches `/` too.",
        list(&Kind::Name),
    ),
    optional(
        "churn",
        "What is counted in the Git history.",
        fields(&[
            optional(
                "halfLifeDays",
                "After so many days, a commit counts half. Default: 90.",
                Kind::Number(Limits { above: Some(0.0), ..ANY_NUMBER }),
            ),
            optional(
                "since",
                "Counts only commits after this one. Default: the whole history.",
                Kind::Name,
            ),
            optional(
                "lines",
                "Counts added and removed lines too. Default: `false`, because Git then compares every version of every file.",
                Kind::Bool,
            ),
            optional("file", "A JSON file in place of the Git history.", Kind::Name),
        ]),
    ),
    optional(
        "apply",
        "What `codemap apply` may do.",
        fields(&[optional(
            "autoApplyRecipes",
            "The recipes that it may write with `--yes`. Default: all that are marked as safe.",
            list(&Kind::Name),
        )]),
    ),
    optional(
        "boundaries",
        "Folders that must not import each other, for the recipe `rule-violations`. `*` matches `/` too.",
        Kind::List {
            of: &fields(&[
                required("name", "Its name in the answer. Each entry has another one.", Kind::Name),
                required("from_glob", "Files that import.", Kind::Name),
                required("to_glob", "Files that they must not import.", Kind::Name),
                optional(
                    "action",
                    "`allow` has no effect yet. Default: `deny`.",
                    Kind::Choice(&["deny", "allow"]),
                ),
            ]),
            may_be_empty: true,
            then: Some(check_boundary_names),
        },
    ),
    optional(
        "rules",
        "Packages and calls that you do not want, for the recipe `rule-violations`. `*` matches `/` too.",
        Kind::List { of: &Kind::Rule, may_be_empty: true, then: Some(check_rule_names) },
    ),
    optional(
        "$schema",
        "Address of a JSON schema, for your editor. Codemap ignores it.",
        Kind::Text,
    ),
];

const RULE_KINDS: [(&str, &[Field]); 2] = [
    (
        "banned-import",
        &[
            required("kind", "An import that you do not want.", Kind::Text),
            required("name", "Its name in the answer.", Kind::Name),
            optional("from", "Only in these files. Default: everywhere.", Kind::Name),
            required("source", "The package or file, such as `lodash*`.", Kind::Name),
            optional("message", "What to say to whoever breaks the rule.", Kind::Text),
        ],
    ),
    (
        "banned-call",
        &[
            required("kind", "A call that you do not want.", Kind::Text),
            required("name", "Its name in the answer.", Kind::Name),
            optional("from", "Only in these files. Default: everywhere.", Kind::Name),
            required("callee", "The function, such as `console.debug`.", Kind::Name),
            optional("message", "What to say to whoever breaks the rule.", Kind::Text),
        ],
    ),
];

/// The settings as a JSON Schema: what a config can say, and what it means.
/// Some rules aren't in it, such as that each gate has a name of its own.
pub fn settings_schema() -> Value {
    let mut schema = schema_of_fields(SETTINGS);
    schema.insert("title".to_owned(), "CodemapUserConfig".into());
    schema.insert(
        "description".to_owned(),
        "The settings in `.codemap/config.json`, `config.ts` or `config.js`.".into(),
    );
    schema.into()
}

fn schema_of_fields(fields: &[Field]) -> Map<String, Value> {
    let properties: Map<String, Value> = fields
        .iter()
        .filter(|field| !PREVIEWS.contains(&field.name))
        .map(|field| {
            let mut schema = schema_of(&field.kind);
            schema.insert("description".to_owned(), field.about.into());
            (field.name.to_owned(), schema.into())
        })
        .collect();
    let required = fields.iter().filter(|field| field.is_required).map(|field| field.name);
    fields_of(json!({
        "type": "object",
        "properties": properties,
        "required": required.collect::<Vec<_>>(),
        "additionalProperties": false,
    }))
}

fn schema_of(kind: &Kind) -> Map<String, Value> {
    fields_of(match kind {
        Kind::Text => json!({ "type": "string" }),
        Kind::Name | Kind::TrimmedName => json!({ "type": "string", "minLength": 1 }),
        Kind::TextOrNull => json!({ "type": ["string", "null"] }),
        Kind::Bool => json!({ "type": "boolean" }),
        Kind::Number(Limits { is_whole, above, from, to }) => {
            let mut schema = json!({ "type": if *is_whole { "integer" } else { "number" } });
            let limits = [("exclusiveMinimum", above), ("minimum", from), ("maximum", to)];
            for (keyword, limit) in limits {
                if let Some(limit) = limit {
                    schema[keyword] = json!(limit);
                }
            }
            schema
        }
        Kind::Choice(choices) => json!({ "enum": choices }),
        Kind::Exactly(only) => json!({ "const": only }),
        Kind::List { of, may_be_empty, .. } => {
            let mut schema = json!({ "type": "array", "items": schema_of(of) });
            if !may_be_empty {
                schema["minItems"] = 1.into();
            }
            schema
        }
        Kind::Fields { of, .. } => schema_of_fields(of).into(),
        Kind::Params => json!({
            "type": "object",
            "additionalProperties": { "type": ["string", "number", "boolean"] },
        }),
        Kind::Rule => {
            let rules = RULE_KINDS.map(|(kind, fields)| {
                let mut schema = Value::from(schema_of_fields(fields));
                let about = schema["properties"]["kind"]["description"].take();
                schema["properties"]["kind"] = json!({ "const": kind, "description": about });
                schema
            });
            json!({ "anyOf": rules })
        }
    })
}

fn fields_of(schema: Value) -> Map<String, Value> {
    match schema {
        Value::Object(fields) => fields,
        _ => Map::new(),
    }
}

pub(crate) fn check(settings: &Value) -> Result<(), String> {
    let mut problems = Problems::default();
    problems.check(Some(settings), &Kind::Fields { of: SETTINGS, then: None });
    if problems.found.is_empty() { Ok(()) } else { Err(problems.describe(settings)) }
}

/// The settings that nobody knows: the place of what holds them, and their names.
pub(crate) fn unknown_settings(settings: &Value) -> Vec<(Vec<String>, Vec<String>)> {
    let mut problems = Problems::default();
    problems.check(Some(settings), &Kind::Fields { of: SETTINGS, then: None });
    let unknown = problems.found.into_iter().filter_map(|problem| match problem.what {
        What::Unknown(names) => Some((problem.path, names)),
        What::Wrong(_) => None,
    });
    unknown.collect()
}

enum What {
    Wrong(String),
    Unknown(Vec<String>),
}

struct Problem {
    path: Vec<String>,
    what: What,
    /// The value can't be used, so nothing that contains it is looked at as a whole.
    is_final: bool,
}

#[derive(Default)]
struct Problems {
    path: Vec<String>,
    found: Vec<Problem>,
}

impl Problems {
    fn add(&mut self, what: What, is_final: bool) {
        self.found.push(Problem { path: self.path.clone(), what, is_final });
    }

    fn wrong(&mut self, message: impl Into<String>) {
        self.add(What::Wrong(message.into()), true);
    }

    /// Too long, too small, or a rule that isn't about the type.
    fn remark(&mut self, message: impl Into<String>) {
        self.add(What::Wrong(message.into()), false);
    }

    fn expected(&mut self, type_name: &str, value: Option<&Value>) {
        let received = match value {
            None => "undefined",
            Some(Value::Null) => "null",
            Some(Value::Bool(_)) => "boolean",
            Some(Value::Number(_)) => "number",
            Some(Value::String(_)) => "string",
            Some(Value::Array(_)) => "array",
            Some(Value::Object(_)) => "object",
        };
        self.wrong(format!("Invalid input: expected {type_name}, received {received}"));
    }

    fn at<T>(&mut self, name: &(impl ToString + ?Sized), look: impl FnOnce(&mut Self) -> T) -> T {
        self.path.push(name.to_string());
        let result = look(self);
        self.path.pop();
        result
    }

    fn check(&mut self, value: Option<&Value>, kind: &Kind) {
        match kind {
            Kind::Text | Kind::Name | Kind::TrimmedName => match value.and_then(Value::as_str) {
                None => self.expected("string", value),
                Some(text) => {
                    let text =
                        if matches!(kind, Kind::TrimmedName) { js::trim(text) } else { text };
                    if text.is_empty() && !matches!(kind, Kind::Text) {
                        self.remark("Too small: expected string to have >=1 characters");
                    }
                }
            },
            Kind::TextOrNull => {
                if !value.is_some_and(|value| value.is_string() || value.is_null()) {
                    self.wrong("Invalid input");
                }
            }
            Kind::Bool => {
                if !value.is_some_and(Value::is_boolean) {
                    self.expected("boolean", value);
                }
            }
            Kind::Number(limits) => match value.and_then(Value::as_f64) {
                Some(number) => self.check_number(number, limits),
                None => self.expected("number", value),
            },
            Kind::Choice(choices) => {
                if !value.and_then(Value::as_str).is_some_and(|text| choices.contains(&text)) {
                    let known = choices.join(r#""|""#);
                    self.wrong(format!(r#"Invalid option: expected one of "{known}""#));
                }
            }
            Kind::Exactly(text) => {
                if value.and_then(Value::as_str) != Some(text) {
                    self.wrong(format!(r#"Invalid input: expected "{text}""#));
                }
            }
            Kind::List { of, may_be_empty, then } => {
                let Some(items) = value.and_then(Value::as_array) else {
                    return self.expected("array", value);
                };
                let before = self.found.len();
                for (index, item) in items.iter().enumerate() {
                    self.at(&index, |problems| problems.check(Some(item), of));
                }
                if items.is_empty() && !may_be_empty {
                    self.remark("Too small: expected array to have >=1 items");
                }
                if let Some(then) = then
                    && self.is_usable_since(before)
                {
                    then(items, self);
                }
            }
            Kind::Fields { of, then } => {
                let Some(map) = value.and_then(Value::as_object) else {
                    return self.expected("object", value);
                };
                let before = self.found.len();
                self.check_fields(map, of);
                if let Some(then) = then
                    && self.is_usable_since(before)
                {
                    then(map, self);
                }
            }
            Kind::Params => {
                let Some(map) = value.and_then(Value::as_object) else {
                    return self.expected("record", value);
                };
                for (name, value) in map {
                    if !(value.is_string() || value.is_number() || value.is_boolean()) {
                        self.at(name, |problems| problems.wrong("Invalid input"));
                    }
                }
            }
            Kind::Rule => {
                let Some(map) = value.and_then(Value::as_object) else {
                    return self.expected("object", value);
                };
                let kind = map.get("kind").and_then(Value::as_str);
                match RULE_KINDS.iter().find(|(name, _)| kind == Some(name)) {
                    Some((_, fields)) => self.check_fields(map, fields),
                    None => self.at("kind", |problems| {
                        problems.wrong(
                            "Invalid discriminator value. Expected 'banned-import' | 'banned-call'",
                        );
                    }),
                }
            }
        }
    }

    fn is_usable_since(&self, before: usize) -> bool {
        self.found[before..].iter().all(|problem| !problem.is_final)
    }

    fn check_fields(&mut self, map: &Map<String, Value>, fields: &[Field]) {
        for Field { name, kind, is_required, .. } in fields {
            let value = map.get(*name);
            if value.is_some() || *is_required {
                self.at(name, |problems| problems.check(value, kind));
            }
        }
        let unknown: Vec<String> = map
            .keys()
            .filter(|key| fields.iter().all(|field| field.name != **key))
            .cloned()
            .collect();
        if !unknown.is_empty() {
            self.add(What::Unknown(unknown), true);
        }
    }

    fn check_number(&mut self, number: f64, limits: &Limits) {
        if limits.is_whole && number.fract() != 0.0 {
            return self.wrong("Invalid input: expected int, received number");
        }
        if limits.is_whole && number.abs() > SAFE {
            return self.wrong(if number > 0.0 {
                "Too big: expected int to be <=9007199254740991"
            } else {
                "Too small: expected int to be >=-9007199254740991"
            });
        }
        if let Some(above) = limits.above.filter(|above| number <= *above) {
            self.remark(format!("Too small: expected number to be >{above}"));
        }
        if let Some(from) = limits.from.filter(|from| number < *from) {
            self.remark(format!("Too small: expected number to be >={from}"));
        }
        if let Some(to) = limits.to.filter(|to| number > *to) {
            self.remark(format!("Too big: expected number to be <={to}"));
        }
    }

    fn describe(&self, settings: &Value) -> String {
        let documented =
            SETTINGS.iter().map(|field| field.name).filter(|name| !PREVIEWS.contains(name));
        let names: Vec<&str> = documented.collect();
        let mut lines = Vec::new();
        for Problem { path, what, .. } in &self.found {
            let gate = gate_name(settings, path);
            match what {
                What::Unknown(keys) => {
                    for key in keys {
                        let hint =
                            if path.is_empty() { did_you_mean(key, &names) } else { String::new() };
                        let key = [path.as_slice(), std::slice::from_ref(key)].concat().join(".");
                        lines.push(format!(
                            r#""{key}"{gate} is not a setting.{hint} Correct the name or delete it."#
                        ));
                    }
                }
                What::Wrong(message) => {
                    let place = if path.is_empty() { "(root)".to_owned() } else { path.join(".") };
                    let end = if message.ends_with('.') { "" } else { "." };
                    lines.push(format!("{place}{gate}: {message}{end}"));
                }
            }
        }
        let is_at_top =
            |problem: &Problem| problem.path.is_empty() && matches!(problem.what, What::Unknown(_));
        if self.found.iter().any(is_at_top) {
            lines.push(format!("The settings are {}.", names.join(", ")));
        }
        lines.join(" ")
    }
}

fn gate_name(settings: &Value, path: &[String]) -> String {
    let [key, index, ..] = path else { return String::new() };
    if key != "gates" {
        return String::new();
    }
    index
        .parse::<usize>()
        .ok()
        .and_then(|index| settings.get("gates")?.get(index)?.get("name")?.as_str())
        .filter(|name| !js::trim(name).is_empty())
        .map_or_else(String::new, |name| format!(r#" (gate "{name}")"#))
}

fn check_gate(gate: &Map<String, Value>, problems: &mut Problems) {
    if gate.contains_key("recipe") == gate.contains_key("sql") {
        problems.at("recipe", |problems| {
            problems.remark("Specify exactly one of recipe or sql.");
        });
    }
    if gate.contains_key("params") && !gate.contains_key("recipe") {
        problems.at("params", |problems| problems.remark("Params require a recipe."));
    }
}

fn text<'a>(item: &'a Value, name: &str) -> &'a str {
    item.get(name).and_then(Value::as_str).unwrap_or_default()
}

fn check_names<'a>(
    items: &'a [Value],
    problems: &mut Problems,
    name_of: impl Fn(&'a Value) -> &'a str,
    describe: impl Fn(&'a Value, &str, usize) -> String,
) {
    let mut first = FxHashMap::default();
    for (index, item) in items.iter().enumerate() {
        let name = name_of(item);
        let before = *first.entry((text(item, "kind"), name)).or_insert(index);
        if before != index {
            problems.at(&index, |problems| {
                problems.at("name", |problems| problems.remark(describe(item, name, before)));
            });
        }
    }
}

fn check_gate_names(gates: &[Value], problems: &mut Problems) {
    check_names(
        gates,
        problems,
        |gate| js::trim(text(gate, "name")),
        |_, name, before| {
            format!(
                r#"Duplicate gate name "{name}" (also at gates.{before}); names must be unique."#
            )
        },
    );
}

fn check_boundary_names(boundaries: &[Value], problems: &mut Problems) {
    check_names(
        boundaries,
        problems,
        |rule| text(rule, "name"),
        |_, name, before| {
            format!(
                r#"Duplicate boundary rule name "{name}" (also at boundaries.{before}); names must be unique."#
            )
        },
    );
}

fn check_rule_names(rules: &[Value], problems: &mut Problems) {
    check_names(
        rules,
        problems,
        |rule| text(rule, "name"),
        |rule, name, before| {
            format!(
                r#"Duplicate {} rule name "{name}" (also at rules.{before}); names must be unique within a kind."#,
                text(rule, "kind")
            )
        },
    );
}

fn check_test_reads(entry: &Map<String, Value>, problems: &mut Problems) {
    if let Some(test) = entry.get("test").and_then(Value::as_str)
        && let Some(issue) = path_issue(test)
    {
        problems.at("test", |problems| problems.remark(format!("testReads test {issue}")));
    }
    let globs = entry.get("globs").and_then(Value::as_array).into_iter().flatten();
    for (index, glob) in globs.filter_map(Value::as_str).enumerate() {
        let issue = match path_issue(glob) {
            Some(issue) => format!("testReads glob {issue}"),
            None if !is_sqlite_glob(js::trim(glob)) => {
                "testReads glob is not a valid SQLite GLOB pattern.".to_owned()
            }
            None => continue,
        };
        problems.at("globs", |problems| problems.at(&index, |problems| problems.remark(issue)));
    }
}

fn path_issue(path: &str) -> Option<&'static str> {
    let path = js::trim(path);
    if path.is_empty() {
        return Some("must not be blank");
    }
    let bytes = path.as_bytes();
    let has_drive = bytes[0].is_ascii_alphabetic()
        && bytes.get(1) == Some(&b':')
        && matches!(bytes.get(2), Some(b'/' | b'\\'));
    if path.starts_with(['/', '\\']) || has_drive {
        return Some("must be a project-relative path, not absolute");
    }
    let path = path.trim_start_matches("./");
    if path.is_empty() {
        return Some("must name a file, not just `./`");
    }
    path.split(['/', '\\']).any(|part| part == "..").then_some("must not contain `..`")
}

/// The only mistake that counts is a range that goes backwards, as in `[z-a]`.
fn is_sqlite_glob(glob: &str) -> bool {
    let mut rest = glob;
    while let Some(open) = rest.find('[') {
        let class = &rest[open + 1..];
        let start = usize::from(class.starts_with('^'));
        let start = start + usize::from(class[start..].starts_with(']'));
        let Some(end) = class[start..].find(']') else { return true };
        let body = class[..start + end].replace(['\\', '[', ']', '&', '~'], r"\$0");
        if Regex::new(&format!("[{body}]")).is_err() {
            return false;
        }
        rest = &class[start + end + 1..];
    }
    true
}
