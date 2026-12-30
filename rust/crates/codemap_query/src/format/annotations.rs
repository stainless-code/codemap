//! Comments of GitHub Actions on the lines of a pull request.
//! <https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions>

use codemap_answers::Row;
use codemap_text::js;

use super::message::message;
use super::{Folder, Gate, above_zero, text};

pub fn annotations(rows: &[Row], folder: &Folder) -> String {
    let lines = rows.iter().filter_map(|row| {
        let path = folder.place(row)?;
        Some(line("notice", row, Some(&path), &message(row, false)))
    });
    lines.collect::<Vec<_>>().join("\n")
}

/// `errors` are gates that couldn't run.
pub fn gate_annotations(
    gates: &[Gate],
    folder: &Folder,
    notices: &[String],
    errors: &[String],
) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.extend(errors.iter().map(|text| format!("::error::{}", data(text))));
    lines.extend(notices.iter().map(|text| format!("::notice::{}", data(text))));
    for gate in gates {
        let level = if gate.level == "note" { "notice" } else { gate.level };
        lines.push(format!("::{level}::{}", data(&gate.result())));
        let rows = gate.rows.iter().map(|row| {
            let signal = text(row, "signal_id").map_or_default(|id| format!(" {id}"));
            let message = format!("{}: {}{signal}", gate.name, message(row, true));
            line(level, row, folder.place(row).as_deref(), &message)
        });
        lines.push(rows.collect::<Vec<_>>().join("\n"));
    }
    lines.join("\n")
}

fn line(level: &str, row: &Row, path: Option<&str>, message: &str) -> String {
    let words: Vec<&str> = message.split(js::is_space).filter(|word| !word.is_empty()).collect();
    let message = data(&words.join(" "));
    let Some(path) = path else {
        return format!("::{level}::{message}");
    };
    let path = data(path).replace(':', "%3A").replace(',', "%2C");
    let line = above_zero(row, "line_start").map(|line| format!(",line={line}"));
    format!("::{level} file={path}{}::{message}", line.unwrap_or_default())
}

fn data(text: &str) -> String {
    text.replace('%', "%25").replace('\r', "%0D").replace('\n', "%0A")
}
