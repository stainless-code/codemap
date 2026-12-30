//! What codemap answers and which settings it takes, described for other
//! languages: as JSON Schema and as TypeScript types. All of it comes from what the
//! program uses itself.

mod answers;
mod check;
mod typescript;

pub use check::Checker;
use codemap_answers::ANSWER_FORMAT;
use codemap_project::config::settings_schema;
use schemars::Schema;
use schemars::generate::SchemaSettings;
use schemars::transform::RecursiveTransform;
use serde_json::{Value, json};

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
    let answers = answers();
    let format = typescript::render(
        json!({
            "title": "AnswerFormat",
            "description": answers.pointer("/$defs/VersionAnswer/properties/answer_format/description"),
            "const": ANSWER_FORMAT,
        }),
        &["AnswerFormat"],
    );
    let answers = typescript::render(answers, &["Answers", "ErrorAnswer"]);
    format!("{HEAD}{format}{answers}\nexport {{}};\n")
}

/// The JSON Schema of the config file.
pub fn settings() -> Value {
    let mut schema = json!({ "$schema": "https://json-schema.org/draft/2020-12/schema" });
    if let (Some(all), Value::Object(settings)) = (schema.as_object_mut(), settings_schema()) {
        all.extend(settings);
    }
    schema
}

/// The same as types of TypeScript.
pub fn settings_for_typescript() -> String {
    format!("{HEAD}{}", typescript::render(settings(), &["CodemapUserConfig"]))
}

const HEAD: &str = "// Written by `just types` from the Rust program. Don't change it by hand.\n";
