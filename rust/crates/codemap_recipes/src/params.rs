use codemap_db::rusqlite::types::Value as Cell;
use codemap_project::{TypedPaths, paths};
use codemap_text::js;
use serde_json::{Map, Value};
use std::path::Path;

use crate::frontmatter::text_of;
use crate::recipe::{Anchor, Param, ParamKind, Recipe};

/// Parameters by name, as they are given: texts from a command, any JSON from
/// a server.
pub type Values = Map<String, Value>;

const PATHS: [&str; 8] =
    ["define_in", "entry", "file", "file_path", "in_file", "path", "path_prefix", "target"];
const PATHS_OR_NAMES: [&str; 3] = ["entry", "module", "target"];
const PATTERNS: [&str; 2] = ["in", "outside"];
/// The limit that cuts nothing.
const ALL: i64 = -1;
/// Between the paths of `changed_files`.
const SEPARATOR: &str = "\u{1e}";

const ROW_LIMIT: &str = "row_limit";

/// Whether a parameter only cuts the list.
pub fn is_list_limit(param: &str) -> bool {
    matches!(param, ROW_LIMIT | "group_limit")
}

/// `old=foo,new=bar`, on top of those of an option before it.
pub fn parse_values(text: &str, values: &mut Values) {
    for part in text.split(',') {
        let (name, value) = part.split_once('=').unwrap_or((part, ""));
        if !name.is_empty() {
            values.insert(name.to_owned(), value.into());
        }
    }
}

/// Paths from the folder in which they were typed.
pub fn read_typed(values: &mut Values, typed: &TypedPaths) {
    for (name, value) in values.iter_mut() {
        let Value::String(text) = value else {
            continue;
        };
        let name = &**name;
        if name == "module" && text.starts_with('.') {
            // What an import says, and no path.
        } else if PATHS_OR_NAMES.contains(&name) {
            *text = typed.in_project_if_file(text);
        } else if PATHS.contains(&name) || PATTERNS.contains(&name) {
            *text = typed.in_project(text);
        }
    }
}

/// The values with which a recipe leaves out no row.
pub fn no_limits(params: &[Param]) -> Values {
    params.iter().filter_map(|param| Some((param.name.clone(), param.no_limit.clone()?))).collect()
}

/// One value for each parameter of the recipe.
#[derive(Clone, Debug, PartialEq)]
pub struct Resolved(pub Vec<Cell>);

impl Resolved {
    /// By name, without those that are `NULL`.
    pub fn by_name(&self, params: &[Param]) -> Values {
        let json = |cell: &Cell| match cell {
            Cell::Text(text) => Some(Value::from(text.as_str())),
            Cell::Integer(number) => Some(Value::from(*number)),
            Cell::Null | Cell::Real(_) | Cell::Blob(_) => None,
        };
        let named = params.iter().zip(&self.0);
        named.filter_map(|(param, cell)| Some((param.name.clone(), json(cell)?))).collect()
    }
}

impl Anchor {
    pub fn name(self) -> &'static str {
        match self {
            Self::Symbol => "symbol",
            Self::File => "file",
            Self::Global => "global",
        }
    }
}

impl ParamKind {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Number => "number",
            Self::Boolean => "boolean",
        }
    }
}

impl Recipe {
    /// A recipe that lists everything can be cut too, so that nobody has to know
    /// which one can. It has to be the last value of the SQL.
    pub(crate) fn with_row_limit(mut self) -> Self {
        if self.params().iter().any(|param| param.name == ROW_LIMIT) {
            return self;
        }
        let sql = js::trim(&self.sql);
        self.sql = format!("{}\nLIMIT ?;\n", sql.strip_suffix(';').unwrap_or(sql));
        self.params.get_or_insert_default().push(Param {
            name: ROW_LIMIT.to_owned(),
            kind: ParamKind::Number,
            required: Some(false),
            default: Some(ALL.into()),
            no_limit: Some(ALL.into()),
            changes_value: false,
            things: None,
            description: Some("Maximum rows to return (default -1, all)".to_owned()),
        });
        self
    }

    /// The same as [`Self::resolve`], for somebody who writes the edits.
    pub fn resolve_edits(&self, given: &Values, root: Option<&Path>) -> Result<Resolved, String> {
        let resolved = self.resolve(given, root)?;
        let is_cut = |(param, cell): (&Param, &Cell)| {
            let lists_all = param.name == ROW_LIMIT && param.default == param.no_limit;
            lists_all && matches!(cell, Cell::Integer(limit) if *limit >= 0)
        };
        if !self.is_own && self.params().iter().zip(&resolved.0).any(is_cut) {
            return Err(format!(
                "codemap apply {id}: row_limit would leave out edits, and half of a change can break the code. Leave it out, or look at the first ones with `codemap query --recipe {id}`.",
                id = self.id
            ));
        }
        Ok(resolved)
    }

    /// Checks what is given and adds the defaults. With `root`, paths count
    /// from there, also if they were given from the top of the repository.
    pub fn resolve(&self, given: &Values, root: Option<&Path>) -> Result<Resolved, String> {
        let by = format!("codemap query --recipe {}:", self.id);
        let params = self.params();
        let is_unknown = |name: &&String| !params.iter().any(|param| param.name == **name);
        if let Some(name) = given.keys().find(is_unknown) {
            let known = if params.is_empty() {
                "This recipe declares no params.".to_owned()
            } else {
                summary(params)
            };
            return Err(format!("{by} unknown param \"{name}\". {known}"));
        }
        let cells = params.iter().map(|param| {
            let Some(value) = given.get(&param.name).or(param.default.as_ref()) else {
                if param.required == Some(true) {
                    return Err(format!(
                        "{by} missing required param \"{}\" ({}). {}",
                        param.name,
                        param.kind.name(),
                        summary(params)
                    ));
                }
                return Ok(Cell::Null);
            };
            let cell = param
                .read(value)
                .map_err(|problem| format!("{by} --params {}{problem}", param.name))?;
            Ok(match (cell, root) {
                (Cell::Text(text), Some(root)) => Cell::Text(param.with_path(&text, root)),
                (cell, _) => cell,
            })
        });
        cells.collect::<Result<_, _>>().map(Resolved)
    }
}

impl Param {
    fn read(&self, value: &Value) -> Result<Cell, String> {
        if value.is_null() {
            return Err(" must not be null (omit the key for optional params).".to_owned());
        }
        let text = text_of(value);
        match self.kind {
            ParamKind::String => Ok(Cell::Text(text)),
            ParamKind::Number => {
                let number = value.as_f64().or_else(|| match value {
                    Value::Bool(is_one) => Some(f64::from(u8::from(*is_one))),
                    _ => js::to_number(&text),
                });
                match number.filter(|number| number.is_finite()) {
                    None => Err(format!("=\"{text}\" is not a number.")),
                    Some(number) if number.fract() != 0.0 => {
                        Err(format!("=\"{text}\" must be an integer."))
                    }
                    Some(number) => Ok(whole(number)),
                }
            }
            ParamKind::Boolean => match &*text {
                "true" | "1" => Ok(Cell::Integer(1)),
                "false" | "0" => Ok(Cell::Integer(0)),
                _ => Err(format!("=\"{text}\" is not a boolean (use true/false or 1/0).")),
            },
        }
    }

    fn with_path(&self, text: &str, root: &Path) -> String {
        if self.name == "changed_files" {
            let paths = text.split(SEPARATOR);
            let paths = paths.map(|path| paths::in_project_or_as_written(root, path));
            return paths.collect::<Vec<_>>().join(SEPARATOR);
        }
        if !PATHS.contains(&&*self.name) {
            return text.to_owned();
        }
        let mut path = text;
        while let Some(rest) = path.strip_prefix("./") {
            path = rest.trim_start_matches('/');
        }
        paths::in_project_or_as_written(root, path)
    }
}

#[expect(clippy::cast_possible_truncation, reason = "larger ones stay a float")]
fn whole(number: f64) -> Cell {
    if number.abs() < 9e15 { Cell::Integer(number as i64) } else { Cell::Real(number) }
}

fn summary(params: &[Param]) -> String {
    let params = params.iter().map(|param| {
        let need = if param.required == Some(true) { "required" } else { "optional" };
        format!("{} ({}, {need})", param.name, param.kind.name())
    });
    format!("Declared params: {}.", params.collect::<Vec<_>>().join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recipe() -> Recipe {
        let about = "---\nparams:\n  - name: file\n    type: string\n    required: true\n  - name: max\n    type: number\n    default: 5\n  - name: all\n    type: boolean\n---\nx";
        Recipe::parse("r", "SELECT 1".to_owned(), Some(about), Path::new("r")).unwrap()
    }

    const ROOT: &str = if cfg!(windows) { r"C:\project" } else { "/project" };

    fn resolve(text: &str) -> Result<Vec<Cell>, String> {
        let mut values = Values::new();
        parse_values(text, &mut values);
        recipe().resolve(&values, Some(Path::new(ROOT))).map(|resolved| resolved.0)
    }

    #[test]
    fn gives_each_parameter_its_value() {
        let text = |text: &str| Cell::Text(text.to_owned());
        assert_eq!(
            resolve("file=././/a.ts,all=true"),
            Ok(vec![text("a.ts"), Cell::Integer(5), Cell::Integer(1)])
        );
        assert_eq!(
            resolve(&format!("file={ROOT}/src/,max= 0x10 ")),
            Ok(vec![text("src/"), Cell::Integer(16), Cell::Null])
        );
    }

    #[test]
    fn says_what_is_wrong() {
        for (given, expected) in [
            (
                "",
                "missing required param \"file\" (string). Declared params: file (string, required), max (number, optional), all (boolean, optional).",
            ),
            (
                "fil=a",
                "unknown param \"fil\". Declared params: file (string, required), max (number, optional), all (boolean, optional).",
            ),
            ("file=a,max=1.5", "--params max=\"1.5\" must be an integer."),
            ("file=a,max=x", "--params max=\"x\" is not a number."),
            ("file=a,all=yes", "--params all=\"yes\" is not a boolean (use true/false or 1/0)."),
        ] {
            assert_eq!(resolve(given), Err(format!("codemap query --recipe r: {expected}")));
        }
    }
}
