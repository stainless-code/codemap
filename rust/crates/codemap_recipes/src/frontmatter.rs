//! The settings above the text of a recipe. They look like YAML, and only what
//! recipes use of it is read.

use codemap_text::js;
use serde_json::{Map, Value};

use crate::recipe::{
    Action, Anchor, Group, Identity, Measure, Param, ParamKind, Plan, Recipe, Scope,
};

/// Parameters that name a symbol.
pub const SYMBOL_PARAMS: [&str; 6] =
    ["name", "symbol", "symbol_name", "callee", "component_name", "imported_name"];
/// Parameters that name files.
pub const FILE_PARAMS: [&str; 5] = ["file", "file_path", "path", "in_file", "changed_files"];

const ANCHORS: [(&str, Anchor); 3] =
    [("symbol", Anchor::Symbol), ("file", Anchor::File), ("global", Anchor::Global)];
const SCOPES: [(&str, Scope); 5] = [
    ("neighbours", Scope::Neighbours),
    ("importers", Scope::Importers),
    ("calls", Scope::Calls),
    ("ancestors", Scope::Ancestors),
    ("descendants", Scope::Descendants),
];

/// The settings, if there are any, and the text.
pub(crate) fn split(about: &str) -> (Option<&str>, &str) {
    let start = about.strip_prefix("---\n").or_else(|| about.strip_prefix("---\r\n"));
    let Some(rest) = start else {
        return (None, about);
    };
    rest.match_indices("\n---")
        .find_map(|(at, end)| {
            let behind = &rest[at + end.len()..];
            let body = behind.strip_prefix('\n').or_else(|| behind.strip_prefix("\r\n"))?;
            Some((Some(&rest[..at]), body))
        })
        .unwrap_or((None, about))
}

pub(crate) fn read(head: &str, recipe: &mut Recipe) -> Result<(), String> {
    let lines: Vec<&str> =
        head.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let head = Head { lines };
    recipe.actions = head.block("actions").map(actions);
    recipe.params = head.block("params").map(params);
    recipe.measure = head.measure(recipe.params())?;
    recipe.group = head.group()?;
    recipe.identity = match (head.block("identity"), &recipe.measure, &recipe.group) {
        (Some(lines), ..) => Some(Identity::Columns(identity(lines)?)),
        (None, Some(Measure { path, name, .. }), _) => Some(Identity::Columns(
            [Some(path), name.as_ref()].into_iter().flatten().cloned().collect(),
        )),
        (None, None, Some(group)) => Some(Identity::AllExcept { except: group.column.clone() }),
        (None, None, None) => None,
    };
    recipe.category = head
        .value("category")
        .and_then(|value| scalar(value).as_str().map(|text| js::trim(text).to_owned()))
        .filter(|category| !category.is_empty());
    recipe.own_anchor = head.one_of("anchor", &ANCHORS)?;
    recipe.plan = head.plan(recipe)?;
    Ok(())
}

pub(crate) fn anchor_of(params: &[Param]) -> Anchor {
    let has = |names: &[&str]| params.iter().any(|param| names.contains(&&*param.name));
    if has(&SYMBOL_PARAMS) {
        Anchor::Symbol
    } else if has(&FILE_PARAMS) {
        Anchor::File
    } else {
        Anchor::Global
    }
}

struct Head<'a> {
    lines: Vec<&'a str>,
}

impl<'a> Head<'a> {
    /// What is behind `key:` in the same line.
    fn value(&self, key: &str) -> Option<&'a str> {
        self.lines.iter().find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))
    }

    /// The lines below `key:`.
    fn block(&self, key: &str) -> Option<&[&'a str]> {
        let start = self.lines.iter().position(|line| {
            let rest = line.strip_prefix(key).map(js::trim);
            rest == Some(":")
        })?;
        Some(until_next_key(&self.lines[start + 1..]))
    }

    fn one_of<T: Copy>(&self, key: &str, known: &[(&str, T)]) -> Result<Option<T>, String> {
        let Some(raw) = self.value(key) else {
            return Ok(None);
        };
        let value = scalar(without_comment(raw));
        let found = known.iter().find(|(name, _)| value.as_str() == Some(name));
        found.map(|(_, found)| Some(*found)).ok_or_else(|| {
            let names: Vec<&str> = known.iter().map(|(name, _)| *name).collect();
            let (value, names) = (js::stringify(&value), names.join(", "));
            format!("{key} {value} is not valid; expected one of: {names}.")
        })
    }

    fn plan(&self, recipe: &Recipe) -> Result<Option<Plan>, String> {
        let scope = self.one_of("plan_scope", &SCOPES)?;
        let depth_param = self.plan_param("plan_depth_param")?;
        let prefix_param = self.plan_param("plan_prefix")?;
        if scope.is_none() && depth_param.is_none() && prefix_param.is_none() {
            return Ok(None);
        }
        for (key, name) in [("plan_depth_param", &depth_param), ("plan_prefix", &prefix_param)] {
            if let Some(name) = name
                && !recipe.params().iter().any(|param| param.name == *name)
            {
                let name = Value::from(name.as_str());
                return Err(format!(
                    "{key} {name} is not a declared param; declare it under `params:` or drop the key."
                ));
            }
        }
        let scope = scope.unwrap_or(Scope::Neighbours);
        let anchor = recipe.anchor();
        let needed = match scope {
            Scope::Neighbours => anchor,
            Scope::Importers => Anchor::File,
            Scope::Calls | Scope::Ancestors | Scope::Descendants => Anchor::Symbol,
        };
        if needed != anchor {
            return Err(format!(
                "plan_scope \"{}\" needs a {} anchor, but this recipe is anchored on \"{}\".",
                name_of(scope, &SCOPES),
                name_of(needed, &ANCHORS),
                name_of(anchor, &ANCHORS)
            ));
        }
        if let Some(prefix) = prefix_param.as_deref().filter(|_| anchor != Anchor::File) {
            return Err(format!(
                "plan_prefix {} is only planned for a file anchor, but this recipe is anchored on \"{}\".",
                Value::from(prefix),
                name_of(anchor, &ANCHORS)
            ));
        }
        if let Some(depth) = depth_param.as_deref().filter(|_| scope == Scope::Neighbours) {
            return Err(format!(
                "plan_depth_param {} needs a multi-hop plan_scope (importers, calls, ancestors, descendants), but this recipe plans the default \"neighbours\" scope.",
                Value::from(depth)
            ));
        }
        Ok(Some(Plan { scope, depth_param, prefix_params: prefix_param.into_iter().collect() }))
    }

    fn plan_param(&self, key: &str) -> Result<Option<String>, String> {
        let Some(raw) = self.value(key) else {
            return Ok(None);
        };
        match scalar(without_comment(raw)) {
            Value::String(name) if !name.is_empty() => Ok(Some(name)),
            _ => Err(format!("{key} must name a declared param.")),
        }
    }

    /// The keys below `block:`, each with its text.
    fn keys(&self, block: &str) -> Option<Vec<(&'a str, String)>> {
        let is_start =
            |line: &&str| line.strip_prefix(block).is_some_and(|rest| rest.starts_with(':'));
        let start = self.lines.iter().position(is_start)?;
        if !without_comment(&self.lines[start][block.len() + 1..]).is_empty() {
            return Some(Vec::new());
        }
        let mut keys: Vec<(&str, String)> = Vec::new();
        for line in until_next_key(&self.lines[start + 1..]) {
            if let Some((key, value)) = indented_key(line) {
                keys.retain(|(known, _)| *known != key);
                keys.push((key, text_of(&scalar(without_comment(value)))));
            }
        }
        Some(keys)
    }

    fn group(&self) -> Result<Option<Group>, String> {
        let Some(mut keys) = self.keys("group") else {
            return Ok(None);
        };
        match (take(&mut keys, "column"), take(&mut keys, "noun")) {
            (Some(column), Some(noun))
                if !column.is_empty() && !noun.is_empty() && keys.is_empty() =>
            {
                Ok(Some(Group { column, noun }))
            }
            _ => Err("group needs the keys column and noun.".to_owned()),
        }
    }

    fn measure(&self, params: &[Param]) -> Result<Option<Measure>, String> {
        let Some(mut keys) = self.keys("measure") else {
            return Ok(None);
        };
        let texts = ["column", "things", "path", "name"].map(|key| take(&mut keys, key));
        let is_good = keys.is_empty() && !texts.iter().flatten().any(String::is_empty);
        let [Some(column), Some(things), Some(path), name] = texts else {
            return Err(BAD_MEASURE.to_owned());
        };
        if !is_good {
            return Err(BAD_MEASURE.to_owned());
        }
        if let Some(param) =
            params.iter().find(|param| param.no_limit.is_some() == param.changes_value)
        {
            return Err(format!(
                "param \"{}\" needs either no_limit (the value with which it leaves no row out) or changes_value: true (it changes {column}), because the recipe has a measure.",
                param.name
            ));
        }
        Ok(Some(Measure { column, things, path, name }))
    }
}

const BAD_MEASURE: &str = "measure needs the keys column, things and path, and may have name.";

fn take(keys: &mut Vec<(&str, String)>, key: &str) -> Option<String> {
    let at = keys.iter().position(|(known, _)| *known == key)?;
    Some(keys.swap_remove(at).1)
}

fn name_of<T: Copy + PartialEq>(value: T, known: &[(&'static str, T)]) -> &'static str {
    known.iter().find(|(_, other)| *other == value).map_or("", |(name, _)| name)
}

fn until_next_key<'b, 'a>(lines: &'b [&'a str]) -> &'b [&'a str] {
    let is_key = |line: &&str| line.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
    let end = lines.iter().position(is_key).unwrap_or(lines.len());
    &lines[..end]
}

/// `key: value`, with a space or more before it.
fn indented_key(line: &str) -> Option<(&str, &str)> {
    line.starts_with(js::is_space).then(|| key_and_value(js::trim(line))).flatten()
}

/// `- key: value`
fn item(line: &str) -> Option<&str> {
    let rest = js::trim(line).strip_prefix('-')?;
    rest.starts_with(js::is_space).then(|| js::trim(rest))
}

fn key_and_value(text: &str) -> Option<(&str, &str)> {
    let end = text.bytes().position(|byte| !js::is_word(byte)).filter(|end| *end > 0)?;
    let value = js::trim(&text[end..]).strip_prefix(':')?;
    Some((&text[..end], js::trim(value)))
}

/// A list of items with keys, up to the first line that is neither.
fn items(lines: &[&str]) -> Vec<Vec<(String, Value)>> {
    let mut items: Vec<Vec<(String, Value)>> = Vec::new();
    let owned = |(key, value): (&str, &str)| (key.to_owned(), scalar(value));
    for line in lines {
        if let Some(first) = item(line).and_then(key_and_value) {
            items.push(vec![owned(first)]);
        } else if let (Some(key), Some(item)) = (indented_key(line), items.last_mut()) {
            item.push(owned(key));
        } else {
            break;
        }
    }
    items
}

fn actions(lines: &[&str]) -> Vec<Action> {
    let mut actions = Vec::new();
    for keys in items(lines) {
        // It is the first key, wherever it is written.
        let mut action = Map::from_iter([("type".to_owned(), Value::from(""))]);
        for (key, value) in keys {
            let is_known = match &*key {
                "type" | "description" | "command" => value.is_string(),
                "auto_fixable" => value.is_boolean(),
                _ => false,
            };
            if is_known {
                action.insert(key, value);
            }
        }
        if action["type"] != "" {
            actions.push(action);
        }
    }
    actions
}

fn params(lines: &[&str]) -> Vec<Param> {
    items(lines).into_iter().filter_map(param).collect()
}

/// Nothing without a name and a type.
fn param(keys: Vec<(String, Value)>) -> Option<Param> {
    let (mut name, mut kind, mut required, mut default) = (None, None, None, None);
    let (mut no_limit, mut changes_value, mut things, mut description) = (None, false, None, None);
    for (key, value) in keys {
        match (&*key, value) {
            ("name", Value::String(text)) => name = Some(text),
            ("type", Value::String(text)) => {
                kind = match &*text {
                    "string" => Some(ParamKind::String),
                    "number" => Some(ParamKind::Number),
                    "boolean" => Some(ParamKind::Boolean),
                    _ => kind,
                }
            }
            ("required", Value::Bool(value)) => required = Some(value),
            ("default", value) => default = Some(value),
            ("no_limit", value) => no_limit = Some(value),
            ("changes_value", Value::Bool(value)) => changes_value = value,
            ("things", Value::String(text)) => things = Some(text),
            ("description", Value::String(text)) => description = Some(text),
            _ => {}
        }
    }
    let (name, kind) = (name?, kind?);
    Some(Param { name, kind, required, default, no_limit, changes_value, things, description })
}

fn identity(lines: &[&str]) -> Result<Vec<String>, String> {
    let mut columns: Vec<String> = Vec::new();
    for line in lines {
        let text = js::trim(line);
        if text.is_empty() || text.starts_with('#') {
            continue;
        }
        match item(line).filter(|item| !item.is_empty()).map(scalar) {
            Some(Value::String(column))
                if !js::trim(&column).is_empty() && !columns.contains(&column) =>
            {
                columns.push(column);
            }
            _ => {
                return Err("identity must be a block list of distinct column names.".to_owned());
            }
        }
    }
    if columns.is_empty() {
        return Err("identity must declare at least one column.".to_owned());
    }
    Ok(columns)
}

fn scalar(raw: &str) -> Value {
    let text = js::trim(raw);
    let quoted = ['"', '\''].iter().find_map(|quote| {
        let is_quoted = text.starts_with(*quote) && text.ends_with(*quote);
        is_quoted.then(|| text.get(1..text.len() - 1).unwrap_or_default())
    });
    match (text, quoted) {
        ("true", _) => true.into(),
        ("false", _) => false.into(),
        (_, Some(text)) => text.into(),
        (text, None) => number(text).map_or_else(|| text.into(), Value::from),
    }
}

/// Digits, perhaps with a minus and a fraction.
fn number(text: &str) -> Option<f64> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, "0"));
    let is_good = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    (is_good(whole) && is_good(fraction)).then(|| text.parse().ok()).flatten()
}

/// `String(value)`
pub(crate) fn text_of(value: &Value) -> String {
    value.as_str().map_or_else(|| js::stringify(value), str::to_owned)
}

fn without_comment(raw: &str) -> &str {
    let text = js::trim(raw);
    if let Some(end) = end_of_quotes(text) {
        return &text[..end];
    }
    let comment = text
        .match_indices('#')
        .map(|(at, _)| at)
        .find(|at| *at == 0 || text[..*at].ends_with(js::is_space));
    comment.map_or(text, |at| js::trim(&text[..at]))
}

fn end_of_quotes(text: &str) -> Option<usize> {
    let quote = text.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let mut is_escaped = false;
    for (at, c) in text.char_indices().skip(1) {
        if is_escaped {
            is_escaped = false;
        } else if c == '\\' && quote == '"' {
            is_escaped = true;
        } else if c == quote {
            return Some(at + 1);
        }
    }
    None
}
