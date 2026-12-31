//! Checks the arguments of a tool against its schema, and says in words what
//! is wrong. The words are those that zod uses in the TypeScript version.

use std::fmt;

use codemap_text::{js, removed_message};
use serde_json::{Map, Number, Value};

/// The largest number that JavaScript counts exactly.
const MAX_INT: f64 = 9_007_199_254_740_991.0;

/// Other names under which a tool takes an argument, because agents try them.
const OTHER_NAMES: [(&str, &str, &[&str]); 2] =
    [("show", "name", &["symbol"]), ("impact", "target", &["name", "symbol"])];

#[derive(Clone, Debug, PartialEq, Eq)]
enum Key {
    Name(String),
    Place(usize),
}

#[derive(Debug)]
pub(crate) struct Issue {
    path: Vec<Key>,
    message: String,
    kind: IssueKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IssueKind {
    /// Something else was expected.
    Other,
    /// The right thing, but too small.
    Small,
    Unknown,
}

/// What is wrong with the arguments.
#[derive(Debug)]
pub(crate) struct Issues(Vec<Issue>);

impl Issues {
    /// `Too small … at rows[0].file_path`, a line for each
    pub(crate) fn for_mcp(&self) -> String {
        let lines = self.0.iter().map(|Issue { path, message, .. }| {
            let mut place = String::new();
            for key in path {
                match key {
                    Key::Place(number) => place.extend(["[", &number.to_string(), "]"]),
                    Key::Name(name) if place.is_empty() => place.push_str(name),
                    Key::Name(name) => place.extend([".", name]),
                }
            }
            if place.is_empty() { message.clone() } else { format!("{message} at {place}") }
        });
        lines.collect::<Vec<_>>().join("\n")
    }

    /// `rows.0.file_path: Too small …`, all in one line
    pub(crate) fn for_http(&self) -> String {
        let parts = self.0.iter().map(|Issue { path, message, .. }| {
            let path: Vec<String> = path.iter().map(ToString::to_string).collect();
            let path = if path.is_empty() { "(root)".to_owned() } else { path.join(".") };
            format!("{path}: {message}")
        });
        parts.collect::<Vec<_>>().join("; ")
    }
}

impl fmt::Display for Key {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Name(name) => formatter.write_str(name),
            Self::Place(place) => write!(formatter, "{place}"),
        }
    }
}

/// The names of the parameters that a recipe has.
pub(crate) type ParamsOf<'a> = &'a dyn Fn(&str) -> Vec<String>;

/// The arguments as the tool reads them, with its own names for them.
pub(crate) fn check(
    tool: &str,
    schema: &Value,
    args: Value,
    params_of: ParamsOf,
) -> Result<Value, Issues> {
    let mut args = with_known_names(tool, args);
    let mut check = Check { tool, params_of, path: Vec::new(), issues: Vec::new() };
    check.visit(schema, Some(&mut args));
    if check.issues.is_empty() {
        return Ok(args);
    }
    // The name of an unknown argument often explains the rest.
    check.issues.sort_by_key(|issue| issue.kind != IssueKind::Unknown);
    Err(Issues(check.issues))
}

fn with_known_names(tool: &str, mut args: Value) -> Value {
    let Some(given) = args.as_object_mut() else { return args };
    for (_, name, others) in OTHER_NAMES.iter().filter(|(owner, _, _)| *owner == tool) {
        if given.contains_key(*name) {
            continue;
        }
        if let Some(value) = others.iter().find_map(|other| given.shift_remove(*other)) {
            given.insert((*name).to_owned(), value);
        }
    }
    args
}

struct Check<'a> {
    tool: &'a str,
    params_of: ParamsOf<'a>,
    path: Vec<Key>,
    issues: Vec<Issue>,
}

impl Check<'_> {
    fn report(&mut self, kind: IssueKind, message: String) {
        let message = self.own_words(kind).unwrap_or(message);
        self.issues.push(Issue { path: self.path.clone(), message, kind });
    }

    fn expected(&mut self, what: &str, value: Option<&Value>) {
        let message = format!("Invalid input: expected {what}, received {}", kind_of(value));
        self.report(IssueKind::Other, message);
    }

    /// What helps more than the words for any value.
    fn own_words(&self, kind: IssueKind) -> Option<String> {
        let name = match &self.path[..] {
            [.., Key::Name(name)] => name,
            [_, Key::Place(_)] if self.tool == "query_batch" => "sql",
            _ => return None,
        };
        let is_small = kind == IssueKind::Small;
        let words = match (self.tool, name) {
            ("search", "texts") => "what to search for? For example 'Cannot read'.",
            ("search", "only") => "needs code, tests or other.",
            ("search", "context") => "needs a number of lines.",
            ("search", "limit") => "needs a whole number, or -1 for all.",
            ("search", "in") if is_small => "needs a folder, file or pattern.",
            ("explore", "names") if is_small => "names must contain at least one symbol",
            (_, "sql" | "recipe" | "name" | "query" | "target" | "from" | "to" | "path")
                if is_small =>
            {
                return Some(format!("{name} must be a non-empty string"));
            }
            _ => return None,
        };
        Some(words.to_owned())
    }

    fn at(&mut self, key: Key, schema: &Value, value: Option<&mut Value>) {
        self.path.push(key);
        self.visit(schema, value);
        self.path.pop();
    }

    fn visit(&mut self, schema: &Value, value: Option<&mut Value>) {
        if let Some(choices) = schema["anyOf"].as_array() {
            return self.visit_choices(choices, value);
        }
        if let Some(options) = schema["enum"].as_array() {
            if !value.is_some_and(|value| options.contains(value)) {
                let options: Vec<String> = options.iter().map(ToString::to_string).collect();
                let message = format!("Invalid option: expected one of {}", options.join("|"));
                self.report(IssueKind::Other, message);
            }
            return;
        }
        match (schema["type"].as_str(), value) {
            (Some("string"), Some(Value::String(text))) => {
                if self.tool == "gate" {
                    *text = js::trim(text).to_owned();
                }
                if schema["minLength"] == 1 && text.is_empty() {
                    let message = "Too small: expected string to have >=1 characters";
                    self.report(IssueKind::Small, message.to_owned());
                }
            }
            (Some("boolean"), Some(Value::Bool(_))) => {}
            (Some("integer"), Some(Value::Number(number))) => self.visit_integer(schema, number),
            (Some("array"), Some(Value::Array(items))) => {
                if schema["minItems"] == 1 && items.is_empty() {
                    let message = "Too small: expected array to have >=1 items";
                    self.report(IssueKind::Small, message.to_owned());
                }
                for (place, item) in items.iter_mut().enumerate() {
                    self.at(Key::Place(place), &schema["items"], Some(item));
                }
            }
            (Some("object"), Some(Value::Object(fields))) => self.visit_object(schema, fields),
            (Some("object"), value) => {
                let is_record = schema.get("propertyNames").is_some();
                self.expected(if is_record { "record" } else { "object" }, value.as_deref());
            }
            (Some("integer"), value) => self.expected("number", value.as_deref()),
            (Some(what), value) => self.expected(what, value.as_deref()),
            (None, value) => self.visit_kinds(&schema["type"], value.as_deref()),
        }
    }

    /// Several kinds, such as the value of a parameter. Without any, all fit.
    fn visit_kinds(&mut self, kinds: &Value, value: Option<&Value>) {
        let Some(kinds) = kinds.as_array() else { return };
        if !kinds.iter().any(|kind| *kind == kind_of(value)) {
            self.report(IssueKind::Other, "Invalid input".to_owned());
        }
    }

    fn visit_choices(&mut self, choices: &[Value], mut value: Option<&mut Value>) {
        let before = self.issues.len();
        let mut close = Vec::new();
        for choice in choices {
            self.visit(choice, value.as_deref_mut());
            let issues = self.issues.split_off(before);
            if issues.is_empty() {
                return;
            }
            // It was meant, and only its content is wrong.
            if issues.iter().all(|issue| issue.kind != IssueKind::Other) {
                close.push(issues);
            }
        }
        match (close.pop(), close.is_empty()) {
            (Some(issues), true) => self.issues.extend(issues),
            _ => self.report(IssueKind::Other, "Invalid input".to_owned()),
        }
    }

    fn visit_integer(&mut self, schema: &Value, number: &mut Number) {
        let value = number.as_f64().unwrap_or(f64::MAX);
        if value.fract() != 0.0 {
            return self.expected("int", Some(&Value::Number(number.clone())));
        }
        if value.abs() > MAX_INT {
            let (what, limit) = if value > 0.0 {
                ("big", "<=9007199254740991")
            } else {
                ("small", ">=-9007199254740991")
            };
            return self
                .report(IssueKind::Other, format!("Too {what}: expected int to be {limit}"));
        }
        let least = schema["minimum"].as_i64().map(|least| (least, ">="));
        let more_than = schema["exclusiveMinimum"].as_i64().map(|least| (least, ">"));
        #[expect(clippy::cast_possible_truncation, reason = "it was compared with the limits")]
        let whole = value as i64;
        // `2.0` is the same number as `2`, but not for everyone who reads it.
        *number = whole.into();
        if let Some((least, sign)) = least.or(more_than)
            && (whole < least || (sign == ">" && whole == least))
        {
            let message = format!("Too small: expected number to be {sign}{least}");
            self.report(IssueKind::Small, message);
        }
    }

    fn visit_object(&mut self, schema: &Value, fields: &mut Map<String, Value>) {
        let none = Map::new();
        let known = schema["properties"].as_object().unwrap_or(&none);
        let is_required = |name: &str| {
            schema["required"].as_array().is_some_and(|required| required.iter().any(|r| r == name))
        };
        for (name, schema) in known {
            let value = fields.get_mut(name);
            if value.is_some() || is_required(name) {
                self.at(Key::Name(name.clone()), schema, value);
            }
        }
        match &schema["additionalProperties"] {
            Value::Bool(false) => {
                let unknown: Vec<&str> = fields
                    .keys()
                    .map(String::as_str)
                    .filter(|name| !known.contains_key(*name))
                    .collect();
                if !unknown.is_empty() {
                    let known: Vec<String> = known
                        .keys()
                        .map(|name| {
                            let note = if is_required(name) { " (required)" } else { "" };
                            format!("{name}{note}")
                        })
                        .collect();
                    let message = self.about_unknown(&unknown, fields, &known);
                    self.issues.push(Issue {
                        path: self.path.clone(),
                        message,
                        kind: IssueKind::Unknown,
                    });
                }
            }
            others if others.is_object() => {
                for (name, value) in fields.iter_mut() {
                    if !known.contains_key(name) {
                        self.at(Key::Name(name.clone()), others, Some(value));
                    }
                }
            }
            _ => {}
        }
    }

    fn about_unknown(
        &self,
        unknown: &[&str],
        args: &Map<String, Value>,
        known: &[String],
    ) -> String {
        let removed: Vec<String> =
            unknown.iter().filter_map(|name| removed_message(name)).collect();
        if !removed.is_empty() {
            return removed.join(" ");
        }
        let names: Vec<String> = unknown.iter().map(|name| format!("\"{name}\"")).collect();
        let mut message = format!("unknown argument {}.", names.join(", "));
        let recipe = args.get("recipe").and_then(Value::as_str);
        if let Some(recipe) = recipe.filter(|_| known.iter().any(|name| name == "params")) {
            let misplaced: Map<String, Value> = (self.params_of)(recipe)
                .into_iter()
                .filter(|name| unknown.contains(&&**name))
                .map(|name| (name.clone(), args[&name].clone()))
                .collect();
            if !misplaced.is_empty() {
                let params = js::stringify(&Value::Object(misplaced));
                message.extend([" Parameters of the recipe go into params: ", &params, "."]);
            }
        }
        let known = if known.is_empty() { "none".to_owned() } else { known.join(", ") };
        format!("{message} Known arguments: {known}.")
    }
}

fn kind_of(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::json;

    use super::*;
    use crate::tools::Tool;

    /// Written by `src/serve-cases.test.ts`.
    const CASES: &str = include_str!("../../tests/arguments.json");

    #[derive(Deserialize)]
    struct Case {
        tool: String,
        args: Value,
        value: Option<Value>,
        mcp: Option<String>,
        http: Option<String>,
    }

    #[test]
    fn says_the_same_as_the_typescript_version() {
        for case in serde_json::from_str::<Vec<Case>>(CASES).unwrap() {
            let mut schema = Tool::find(&case.tool).unwrap().schema().clone();
            // Only this version has it.
            schema["properties"].as_object_mut().unwrap().shift_remove("root").unwrap();
            let shown = format!("{} {}", case.tool, case.args);
            match check(&case.tool, &schema, case.args, &|_| Vec::new()) {
                Ok(value) => assert_eq!(Some(value), case.value, "{shown}"),
                Err(issues) => {
                    assert_eq!(Some(issues.for_mcp()), case.mcp, "{shown}");
                    assert_eq!(Some(issues.for_http()), case.http, "{shown}");
                }
            }
        }
    }

    #[test]
    fn says_where_a_parameter_belongs() {
        let schema = Tool::find("query_recipe").unwrap().schema();
        let args = json!({ "recipe": "fan-in", "row_limit": -1, "other": 1 });
        let params = |recipe: &str| {
            assert_eq!(recipe, "fan-in");
            vec!["row_limit".to_owned(), "path_prefix".to_owned()]
        };
        let issues = check("query_recipe", schema, args, &params).unwrap_err();
        assert!(
            issues.for_mcp().starts_with(
                r#"unknown argument "row_limit", "other". Parameters of the recipe go into params: {"row_limit":-1}. Known arguments: recipe (required), "#
            ),
            "{}",
            issues.for_mcp()
        );
    }
}
