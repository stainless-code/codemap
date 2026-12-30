//! What codemap answers, described for other languages: as JSON Schema and as
//! TypeScript types. All of it comes from the types in Rust.

mod answers;
mod check;
mod typescript;

pub use check::Checker;
use codemap_answers::ANSWER_FORMAT;
use schemars::Schema;
use schemars::generate::SchemaSettings;
use schemars::transform::RecursiveTransform;
use serde_json::Value;

/// The JSON Schema of an object that has every answer, by its command.
pub fn answers() -> Value {
    let settings = SchemaSettings::draft2020_12()
        .for_serialize()
        .with_transform(RecursiveTransform(leave_out_null));
    let mut schema = settings.into_generator().into_root_schema_for::<answers::Answers>();
    schema.insert("x-answer-format".to_owned(), ANSWER_FORMAT.into());
    schema.to_value()
}

/// A field that may be missing is never `null`: what isn't there is left out.
/// The few that can be both say `x-can-be-null`.
fn leave_out_null(schema: &mut Schema) {
    let required: Vec<Value> =
        schema.get("required").and_then(Value::as_array).cloned().unwrap_or_default();
    let Some(fields) = schema.get_mut("properties").and_then(Value::as_object_mut) else { return };
    for (_, field) in
        fields.iter_mut().filter(|(name, _)| !required.contains(&Value::from(&***name)))
    {
        let Some(field) = field.as_object_mut() else { continue };
        if field.shift_remove("x-can-be-null").is_some() {
            continue;
        }
        if let Some(Value::Array(types)) = field.get_mut("type") {
            types.retain(|name| name != "null");
            if let [only] = &types[..] {
                field["type"] = only.clone();
            }
        }
        if let Some(Value::Array(choices)) = field.get_mut("anyOf") {
            choices.retain(|choice| choice["type"] != "null");
            if let [Value::Object(only)] = &mut choices[..] {
                let only = std::mem::take(only);
                field.shift_remove("anyOf");
                field.extend(only);
            }
        }
    }
}

/// The same as types of TypeScript.
pub fn answers_for_typescript() -> String {
    let mut schema = answers();
    let format = schema.as_object_mut().and_then(|schema| schema.shift_remove("x-answer-format"));
    let format = format.expect("it was just added");
    format!(
        "{HEAD}\n/** The version of these answers: `codemap version --json` says which one a program has. */\nexport type AnswerFormat = {format};\n{}\nexport {{}};\n",
        typescript::render(&schema, &["Answers", "ErrorAnswer"])
    )
}

const HEAD: &str = "// Written by `just types` from the types in Rust. Don't change it by hand.\n";
