//! Until `codemap_answers` has the recipes: the few that change files, those of
//! the project, and their parameters.

use std::fs;

use codemap_db::rusqlite::types::Value;
use codemap_project::{Config, Refusal};
use codemap_text::{did_you_mean, js};

use super::args::Params;

macro_rules! bundled {
    ($($id:literal),*) => {
        [$((
            $id,
            include_str!(concat!("../../../../../templates/recipes/", $id, ".sql")),
            include_str!(concat!("../../../../../templates/recipes/", $id, ".md")),
        )),*]
    };
}

const BUNDLED: [(&str, &str, &str); 5] = bundled![
    "migrate-deprecated",
    "migrate-import-source",
    "migrate-jsx-prop",
    "rename-preview",
    "unused-imports"
];

pub(super) struct Loaded {
    pub(super) sql: String,
    pub(super) is_bundled: bool,
    pub(super) auto_fixable: Option<bool>,
    params: Vec<Param>,
}

#[derive(Default)]
struct Param {
    name: String,
    kind: String,
    is_required: bool,
    default: Option<String>,
}

pub(super) fn load(config: &Config, id: &str) -> Result<Loaded, Refusal> {
    let folder = config.state_dir.join("recipes");
    if let Ok(sql) = fs::read_to_string(folder.join(format!("{id}.sql"))) {
        let about = fs::read_to_string(folder.join(format!("{id}.md"))).unwrap_or_default();
        return Ok(Loaded::of(&sql, &about, false));
    }
    if let Some((_, sql, about)) = BUNDLED.iter().find(|(known, ..)| *known == id) {
        return Ok(Loaded::of(sql, about, true));
    }
    let hint = did_you_mean(id, &BUNDLED.map(|(id, ..)| id));
    Err(Refusal(format!(
        "codemap apply: unknown recipe \"{id}\".{hint} Run `codemap recipes <term>` to search the catalog."
    )))
}

impl Loaded {
    fn of(sql: &str, about: &str, is_bundled: bool) -> Self {
        let front = about.replace("\r\n", "\n");
        let front = front.strip_prefix("---\n").and_then(|rest| rest.split_once("\n---\n"));
        let front = front.map_or("", |(front, _)| front);
        let actions = list(front, "actions");
        let is_on = |item: &Vec<(String, String)>, name: &str| {
            item.iter().any(|(key, value)| key == name && value == "true")
        };
        let params = list(front, "params").into_iter().map(|item| {
            let mut param = Param { is_required: is_on(&item, "required"), ..Param::default() };
            for (key, value) in item {
                match &*key {
                    "name" => param.name = value,
                    "type" => param.kind = value,
                    "default" => param.default = Some(value),
                    _ => {}
                }
            }
            param
        });
        Self {
            sql: sql.to_owned(),
            is_bundled,
            auto_fixable: (!actions.is_empty())
                .then(|| actions.iter().any(|action| is_on(action, "auto_fixable"))),
            params: params.collect(),
        }
    }

    pub(super) fn values(&self, id: &str, given: &Params) -> Result<Vec<Value>, Refusal> {
        let refuse = |problem: String| Refusal(format!("codemap query --recipe {id}: {problem}"));
        let declared: Vec<_> = self
            .params
            .iter()
            .map(|param| {
                let need = if param.is_required { "required" } else { "optional" };
                format!("{} ({}, {need})", param.name, param.kind)
            })
            .collect();
        let declared = if declared.is_empty() {
            "This recipe declares no params.".to_owned()
        } else {
            format!("Declared params: {}.", declared.join(", "))
        };
        let mut names = given.names();
        if let Some(name) = names.find(|name| self.params.iter().all(|param| param.name != *name)) {
            return Err(refuse(format!("unknown param \"{name}\". {declared}")));
        }
        self.params
            .iter()
            .map(|param| match given.get(&param.name).or(param.default.as_deref()) {
                Some(text) => param
                    .value(text)
                    .map_err(|why| refuse(format!("--params {}=\"{text}\" {why}", param.name))),
                None if param.is_required => Err(refuse(format!(
                    "missing required param \"{}\" ({}). {declared}",
                    param.name, param.kind
                ))),
                None => Ok(Value::Null),
            })
            .collect()
    }
}

impl Param {
    #[expect(clippy::cast_possible_truncation, reason = "it is whole, and SQLite has no larger")]
    fn value(&self, text: &str) -> Result<Value, &'static str> {
        match &*self.kind {
            "number" => match js::trim(text).parse::<f64>() {
                Ok(number) if number.is_finite() && number.fract() == 0.0 => {
                    Ok(Value::Integer(number as i64))
                }
                Ok(number) if number.is_finite() => Err("must be an integer."),
                _ => Err("is not a number."),
            },
            "boolean" => match text {
                "true" | "1" => Ok(Value::Integer(1)),
                "false" | "0" => Ok(Value::Integer(0)),
                _ => Err("is not a boolean (use true/false or 1/0)."),
            },
            _ => Ok(Value::Text(text.to_owned())),
        }
    }
}

/// The items of a list in the front matter, each with its keys.
fn list(front: &str, name: &str) -> Vec<Vec<(String, String)>> {
    let mut lines = front.split('\n').skip_while(|line| js::trim_end(line) != format!("{name}:"));
    lines.next();
    let mut items: Vec<Vec<(String, String)>> = Vec::new();
    for line in lines.take_while(|line| line.starts_with([' ', '\t', '-'])) {
        let line = js::trim(line);
        let (is_new, line) = line.strip_prefix("- ").map_or((false, line), |line| (true, line));
        let Some((key, value)) = line.split_once(':') else { continue };
        if is_new {
            items.push(Vec::new());
        }
        if let Some(item) = items.last_mut() {
            let value = js::trim(value).trim_matches(['"', '\'']);
            item.push((js::trim(key).to_owned(), value.to_owned()));
        }
    }
    items
}
