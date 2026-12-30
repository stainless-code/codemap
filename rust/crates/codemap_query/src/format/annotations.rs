//! Comments of GitHub Actions on the lines of a pull request.
//! <https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions>

use codemap_answers::Row;
use codemap_text::js;

use super::message::message;
use super::{Gate, above_zero, place, text};

pub fn annotations(rows: &[Row]) -> String {
    let lines = rows.iter().filter(|row| place(row).is_some());
    lines.map(|row| line("notice", row, &message(row, false))).collect::<Vec<_>>().join("\n")
}

/// `errors` are gates that couldn't run.
pub fn gate_annotations(gates: &[Gate], notices: &[String], errors: &[String]) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.extend(errors.iter().map(|text| format!("::error::{}", data(text))));
    lines.extend(notices.iter().map(|text| format!("::notice::{}", data(text))));
    for gate in gates {
        let level = if gate.level == "note" { "notice" } else { gate.level };
        lines.push(format!("::{level}::{}", data(&gate.result())));
        let rows = gate.rows.iter().map(|row| {
            let signal = text(row, "signal_id").map_or_default(|id| format!(" {id}"));
            line(level, row, &format!("{}: {}{signal}", gate.name, message(row, true)))
        });
        lines.push(rows.collect::<Vec<_>>().join("\n"));
    }
    lines.join("\n")
}

fn line(level: &str, row: &Row, message: &str) -> String {
    let words: Vec<&str> = message.split(js::is_space).filter(|word| !word.is_empty()).collect();
    let message = data(&words.join(" "));
    let Some(path) = place(row) else {
        return format!("::{level}::{message}");
    };
    let path = data(path).replace(':', "%3A").replace(',', "%2C");
    let line = above_zero(row, "line_start").map(|line| format!(",line={line}"));
    format!("::{level} file={path}{}::{message}", line.unwrap_or_default())
}

fn data(text: &str) -> String {
    text.replace('%', "%25").replace('\r', "%0D").replace('\n', "%0A")
}
