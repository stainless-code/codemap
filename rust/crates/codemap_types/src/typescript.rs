//! TypeScript types of a JSON Schema, as far as our own types need it. A keyword
//! that it doesn't know is a panic, so that no type says less than its schema.

use std::fmt::Write;
use std::iter;

use serde_json::{Map, Value};

type Schema = Map<String, Value>;

/// They say more than a type of TypeScript can.
const LEFT_OUT: [&str; 7] =
    ["format", "minimum", "exclusiveMinimum", "maximum", "minLength", "minItems", "maxItems"];

/// The types of a schema and of all that it uses. Only `exported` can be
/// imported, so the names of the others may change.
pub(crate) fn render(mut schema: Value, exported: &[&str]) -> String {
    let mut text = String::new();
    let mut take = |name| schema.as_object_mut().and_then(|schema| schema.shift_remove(name));
    let (_, _, named, title) =
        (take("$schema"), take("x-answer-format"), take("$defs"), take("title"));
    let name = title.as_ref().and_then(Value::as_str).expect("a type has a name");
    let named = named.as_ref().and_then(Value::as_object);
    let others = named.into_iter().flatten().map(|(name, one)| (&**name, one));
    for (name, schema) in iter::once((name, &schema)).chain(others) {
        let start = if exported.contains(&name) { "export " } else { "" };
        let description = comment(schema, "");
        if schema.get("properties").is_some() {
            write!(text, "\n{description}{start}interface {name} {}\n", type_of(schema, ""))
        } else {
            write!(text, "\n{description}{start}type {name} = {};\n", type_of(schema, ""))
        }
        .expect("a text takes everything");
    }
    text
}

fn type_of(schema: &Value, indent: &str) -> String {
    // `true` takes everything.
    let Some(schema) = schema.as_object() else { return "unknown".to_owned() };
    let choices: Vec<String> = schema
        .iter()
        .filter_map(|(keyword, value)| match &**keyword {
            "description" | "required" | "properties" | "items" | "additionalProperties" => None,
            "$ref" => {
                let path = value.as_str().and_then(|path| path.strip_prefix("#/$defs/"));
                Some(path.expect("a type of this schema").to_owned())
            }
            "const" => Some(value.to_string()),
            "enum" => Some(either(list(value).iter().map(Value::to_string))),
            "anyOf" | "oneOf" => Some(either(list(value).iter().map(|one| type_of(one, indent)))),
            // A choice of known values says its type too.
            "type" if ["const", "enum"].iter().any(|known| schema.contains_key(*known)) => None,
            "type" => Some(match value.as_array() {
                Some(types) => either(types.iter().map(|one| simple(one, schema, indent))),
                None => simple(value, schema, indent),
            }),
            keyword if LEFT_OUT.contains(&keyword) => None,
            keyword => panic!("no type for `{keyword}` in {schema:?}"),
        })
        .collect();
    match &choices[..] {
        [] => "unknown".to_owned(),
        [one] => one.clone(),
        several => panic!("several types at once: {several:?}"),
    }
}

fn simple(name: &Value, schema: &Schema, indent: &str) -> String {
    match name.as_str().unwrap_or_default() {
        "integer" | "number" => "number".to_owned(),
        "array" => {
            let item = type_of(&schema["items"], indent);
            if item.contains(' ') { format!("({item})[]") } else { format!("{item}[]") }
        }
        "object" => fields(schema, indent),
        name => name.to_owned(),
    }
}

fn fields(schema: &Schema, indent: &str) -> String {
    let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
        let value = schema
            .get("additionalProperties")
            .map_or_else(|| "unknown".to_owned(), |value| type_of(value, indent));
        return format!("Record<string, {value}>");
    };
    let required = schema.get("required").map_or_default(list);
    let inner = format!("{indent}  ");
    let mut text = "{\n".to_owned();
    for (name, value) in properties {
        let is_name = name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        let key = if is_name { name.clone() } else { Value::from(&**name).to_string() };
        let mark = if required.iter().any(|one| one == name) { "" } else { "?" };
        text.push_str(&comment(value, &inner));
        writeln!(text, "{inner}{key}{mark}: {};", type_of(value, &inner))
            .expect("a text takes everything");
    }
    text + indent + "}"
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or_default(Vec::as_slice)
}

fn either(types: impl Iterator<Item = String>) -> String {
    let mut known = Vec::new();
    for one in types {
        if !known.contains(&one) {
            known.push(one);
        }
    }
    known.join(" | ")
}

fn comment(schema: &Value, indent: &str) -> String {
    let Some(text) = schema.get("description").and_then(Value::as_str) else {
        return String::new();
    };
    let lines: Vec<&str> = text.split('\n').collect();
    if let [line] = lines[..] {
        return format!("{indent}/** {line} */\n");
    }
    let lines =
        lines.iter().map(|line| format!("{indent} * {line}").trim_ascii_end().to_owned() + "\n");
    format!("{indent}/**\n{}{indent} */\n", lines.collect::<String>())
}
