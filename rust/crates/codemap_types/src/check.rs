//! Compares answers with their schema, for tests. It is stricter than a schema:
//! a field that the schema doesn't name is wrong too, because nobody could know
//! it from the published types.

use serde_json::{Map, Value};

#[derive(Debug)]
pub struct Checker {
    schema: Value,
}

impl Default for Checker {
    fn default() -> Self {
        Self { schema: crate::answers() }
    }
}

impl Checker {
    /// The names in `Answers`.
    pub fn commands(&self) -> impl Iterator<Item = &str> {
        self.schema["properties"].as_object().into_iter().flatten().map(|(name, _)| &**name)
    }

    /// What `Answers` calls the answer to these arguments: the name that says
    /// the most of them.
    pub fn command_of(&self, args: &[&str]) -> Option<&str> {
        let words: Vec<&str> =
            args.iter().map(|arg| arg.split_once('=').map_or(*arg, |(flag, _)| flag)).collect();
        let command = self.commands().filter(|name| {
            let mut parts = name.split(' ');
            parts.next() == words.first().copied() && parts.all(|part| words.contains(&part))
        });
        // The first of several, so what only leaves out rows comes last.
        command.reduce(|a, b| if b.split(' ').count() > a.split(' ').count() { b } else { a })
    }

    /// Where an answer isn't what `Answers` says.
    pub fn problems(&self, command: &str, answer: &Value) -> Vec<String> {
        let mut problems = Vec::new();
        self.check(&self.schema["properties"][command], answer, command, &mut problems);
        problems
    }

    /// The same for a type that `Answers` uses, such as `ErrorAnswer`.
    pub fn problems_of_part(&self, name: &str, value: &Value) -> Vec<String> {
        let mut problems = Vec::new();
        self.check(&self.schema["$defs"][name], value, name, &mut problems);
        problems
    }

    fn check(&self, schema: &Value, value: &Value, at: &str, problems: &mut Vec<String>) {
        let Some(keywords) = schema.as_object() else { return };
        for (keyword, expected) in keywords {
            let is_right = match &**keyword {
                "$ref" => {
                    let name = expected.as_str().and_then(|path| path.strip_prefix("#/$defs/"));
                    let named = name.map(|name| &self.schema["$defs"][name]);
                    self.check(named.expect("a type of this schema"), value, at, problems);
                    true
                }
                "type" => match expected {
                    Value::Array(types) => types.iter().any(|one| is_a(one, value)),
                    one => is_a(one, value),
                },
                "const" => value == expected,
                "enum" => expected.as_array().is_some_and(|known| known.contains(value)),
                "anyOf" | "oneOf" => self.check_choices(expected, value, at, problems),
                "properties" => {
                    self.check_fields(keywords, value, at, problems);
                    true
                }
                "additionalProperties" => {
                    for (name, value) in value.as_object().into_iter().flatten() {
                        self.check(expected, value, &format!("{at}.{name}"), problems);
                    }
                    true
                }
                "items" => {
                    for value in value.as_array().into_iter().flatten() {
                        self.check(expected, value, &format!("{at}[]"), problems);
                    }
                    true
                }
                "minimum" => value.as_f64().is_none_or(|value| Some(value) >= expected.as_f64()),
                "description" | "required" | "format" | "maximum" | "minItems" | "maxItems" => true,
                keyword => panic!("`{keyword}` isn't checked yet"),
            };
            if !is_right {
                problems.push(format!("{at}: {value} is not {keyword} {expected}"));
            }
        }
    }

    /// One of them has to fit. If none does, the one that comes closest says why.
    fn check_choices(
        &self,
        choices: &Value,
        value: &Value,
        at: &str,
        problems: &mut Vec<String>,
    ) -> bool {
        let tries = choices.as_array().into_iter().flatten().map(|choice| {
            let mut problems = Vec::new();
            self.check(choice, value, at, &mut problems);
            problems
        });
        let Some(closest) = tries.min_by_key(Vec::len) else { return false };
        problems.extend(closest);
        true
    }

    fn check_fields(
        &self,
        schema: &Map<String, Value>,
        value: &Value,
        at: &str,
        problems: &mut Vec<String>,
    ) {
        let (Some(fields), Some(known)) = (value.as_object(), schema["properties"].as_object())
        else {
            return;
        };
        let required = schema.get("required").and_then(Value::as_array).into_iter().flatten();
        let missing = required.filter_map(Value::as_str).filter(|name| !fields.contains_key(*name));
        problems.extend(missing.map(|name| format!("{at}: `{name}` is missing")));
        for (name, value) in fields {
            match known.get(name) {
                Some(schema) => self.check(schema, value, &format!("{at}.{name}"), problems),
                None => problems.push(format!("{at}: `{name}` isn't in the schema")),
            }
        }
    }
}

fn is_a(name: &Value, value: &Value) -> bool {
    match name.as_str() {
        Some("null") => value.is_null(),
        Some("boolean") => value.is_boolean(),
        Some("string") => value.is_string(),
        Some("number") => value.is_number(),
        Some("integer") => value.is_i64() || value.is_u64(),
        Some("array") => value.is_array(),
        Some("object") => value.is_object(),
        _ => false,
    }
}
