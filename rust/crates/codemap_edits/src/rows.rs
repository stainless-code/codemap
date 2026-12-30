//! Edits as rows: `file_path`, `line_start`, `before_pattern`, `after_pattern`.

use serde_json::{Map, Value};

use crate::Problem;

pub type Row = Map<String, Value>;

const LARGEST_WHOLE_NUMBER: f64 = 9_007_199_254_740_991.0;

/// Rows that someone wrote or saved, for example from `query --surface`.
pub fn read_rows(rows: Value) -> Result<Vec<Row>, Problem> {
    let refuse =
        |problem: &str| Problem::Refused(format!("codemap apply: invalid apply rows — {problem}"));
    let Value::Array(rows) = rows else { return Err(refuse("rows: expected an array")) };
    if rows.is_empty() {
        return Err(refuse("rows: expected a non-empty array"));
    }
    let problems: Vec<String> = rows
        .iter()
        .enumerate()
        .flat_map(|(index, row)| {
            problems_of(row).into_iter().map(move |it| format!("{index}.{it}"))
        })
        .collect();
    if !problems.is_empty() {
        return Err(refuse(&problems.join("; ")));
    }
    Ok(rows.into_iter().filter_map(object).collect())
}

fn object(row: Value) -> Option<Row> {
    match row {
        Value::Object(row) => Some(row),
        _ => None,
    }
}

/// The words of zod, which reads the rows in the TypeScript version.
fn problems_of(row: &Value) -> Vec<String> {
    let nested = row.as_object().filter(|row| !row.contains_key("file_path"));
    let Some((fields, nested)) = nested.and_then(|row| Some((row, row.get("row")?))) else {
        return problems_of_edit(row, "");
    };
    let mut problems = problems_of_edit(nested, "row");
    problems.extend(optional_text(fields, "signal_id", ""));
    if !fields.contains_key("evidence_hash") {
        problems.push(invalid("evidence_hash", "nonoptional", None));
    }
    problems
}

fn problems_of_edit(row: &Value, at: &str) -> Vec<String> {
    let Some(fields) = row.as_object() else {
        let place = if at.is_empty() { "(root)" } else { at };
        return vec![invalid(place, "object", Some(row))];
    };
    let at = if at.is_empty() { String::new() } else { format!("{at}.") };
    let mut problems = Vec::new();
    let text = |name: &str, may_be_empty: bool| match fields.get(name) {
        Some(Value::String(text)) if may_be_empty || !text.is_empty() => None,
        Some(Value::String(_)) => {
            Some(format!("{at}{name}: Too small: expected string to have >=1 characters"))
        }
        other => Some(invalid(&format!("{at}{name}"), "string", other)),
    };
    problems.extend(text("file_path", false));
    problems.extend(problems_of_line(fields.get("line_start"), &format!("{at}line_start")));
    problems.extend(text("before_pattern", false));
    problems.extend(text("after_pattern", true));
    for name in ["if_hash", "signal_id", "evidence_hash"] {
        problems.extend(optional_text(fields, name, &at));
    }
    problems
}

fn problems_of_line(line: Option<&Value>, place: &str) -> Vec<String> {
    let Some(number) = line.and_then(Value::as_f64) else {
        return vec![invalid(place, "number", line)];
    };
    let mut problems = Vec::new();
    if number.fract() != 0.0 {
        return vec![invalid(place, "int", line)];
    } else if number > LARGEST_WHOLE_NUMBER {
        problems.push(format!("{place}: Too big: expected int to be <={LARGEST_WHOLE_NUMBER}"));
    } else if number < -LARGEST_WHOLE_NUMBER {
        problems.push(format!("{place}: Too small: expected int to be >=-{LARGEST_WHOLE_NUMBER}"));
    }
    if number <= 0.0 {
        problems.push(format!("{place}: Too small: expected number to be >0"));
    }
    problems
}

fn optional_text(fields: &Row, name: &str, at: &str) -> Option<String> {
    let value = fields.get(name).filter(|value| !value.is_string())?;
    Some(invalid(&format!("{at}{name}"), "string", Some(value)))
}

fn invalid(place: &str, expected: &str, received: Option<&Value>) -> String {
    let received = match received {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    };
    format!("{place}: Invalid input: expected {expected}, received {received}")
}

/// The four fields without which a row changes nothing.
pub(crate) struct Edit<'a> {
    pub(crate) file_path: &'a str,
    pub(crate) line: u64,
    pub(crate) before: &'a str,
    pub(crate) after: &'a str,
}

impl<'a> Edit<'a> {
    pub(crate) fn of(row: &'a Row) -> Option<Self> {
        Some(Self {
            file_path: text(row, "file_path").filter(|path| !path.is_empty())?,
            line: row.get("line_start").and_then(whole_number).filter(|line| *line > 0)?,
            before: text(row, "before_pattern").filter(|before| !before.is_empty())?,
            after: text(row, "after_pattern")?,
        })
    }
}

pub(crate) fn text<'a>(row: &'a Row, name: &str) -> Option<&'a str> {
    row.get(name).and_then(Value::as_str)
}

/// `3.0` is a whole number in JavaScript. Not below zero.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "it is whole and not negative"
)]
pub(crate) fn whole_number(value: &Value) -> Option<u64> {
    value.as_u64().or_else(|| {
        let number = value.as_f64()?;
        (number >= 0.0 && number.fract() == 0.0).then_some(number as u64)
    })
}

pub(crate) fn is_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn problem(rows: Value) -> String {
        let problem = read_rows(rows).map(|_| ()).unwrap_err().to_string();
        problem.strip_prefix("codemap apply: invalid apply rows — ").unwrap().to_owned()
    }

    #[test]
    fn says_what_is_wrong_with_a_row() {
        assert_eq!(problem(json!({})), "rows: expected an array");
        assert_eq!(problem(json!([])), "rows: expected a non-empty array");
        assert_eq!(
            problem(json!([1])),
            "0.(root): Invalid input: expected object, received number"
        );
        assert_eq!(
            problem(
                json!([{"file_path": 4, "line_start": 1.5, "before_pattern": "", "after_pattern": "", "if_hash": null}])
            ),
            "0.file_path: Invalid input: expected string, received number; 0.line_start: Invalid input: expected int, received number; 0.before_pattern: Too small: expected string to have >=1 characters; 0.if_hash: Invalid input: expected string, received null"
        );
        let edit = |line: Value| json!([{"file_path": "a", "line_start": line, "before_pattern": "x", "after_pattern": ""}]);
        for (line, expected) in [
            (json!(0), "Too small: expected number to be >0"),
            (json!("1"), "Invalid input: expected number, received string"),
            (json!(1e20), "Too big: expected int to be <=9007199254740991"),
            (
                json!(-1e20),
                "Too small: expected int to be >=-9007199254740991; 0.line_start: Too small: expected number to be >0",
            ),
        ] {
            assert_eq!(problem(edit(line)), format!("0.line_start: {expected}"));
        }
    }

    #[test]
    fn a_row_of_a_surface_holds_the_edit_in_row() {
        let edit =
            json!({"file_path": "a", "line_start": 1, "before_pattern": "x", "after_pattern": ""});
        read_rows(json!([edit, {"row": edit, "evidence_hash": null}])).unwrap();
        assert_eq!(
            problem(
                json!([edit, {"row": {"file_path": "a", "line_start": 0, "before_pattern": "x", "after_pattern": ""}, "signal_id": 4}])
            ),
            "1.row.line_start: Too small: expected number to be >0; 1.signal_id: Invalid input: expected string, received number; 1.evidence_hash: Invalid input: expected nonoptional, received undefined"
        );
        assert_eq!(
            problem(json!([{"row": null, "evidence_hash": 1}])),
            "0.row: Invalid input: expected object, received null"
        );
    }
}
