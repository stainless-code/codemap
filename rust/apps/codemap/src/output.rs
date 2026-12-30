use std::env;
use std::fmt::Display;
use std::io::{self, IsTerminal, Write};
use std::process::ExitCode;

use serde::Serialize;

/// A reader such as `head` may stop early, which is no failure.
pub(crate) fn print(line: impl Display) {
    drop(writeln!(io::stdout(), "{line}"));
}

/// A text that has its own line end.
pub(crate) fn print_text(text: impl Display) {
    drop(write!(io::stdout(), "{text}"));
}

pub(crate) fn note(line: impl Display) {
    drop(writeln!(io::stderr(), "{line}"));
}

/// Why there is no answer. A program that asked for JSON gets it as JSON, in
/// the place of the answer.
pub(crate) fn fail(reason: impl Display, as_json: bool) -> ExitCode {
    explain(reason, as_json);
    ExitCode::FAILURE
}

pub(crate) fn explain(reason: impl Display, as_json: bool) {
    if as_json {
        print(serde_json::json!({ "error": reason.to_string() }));
    } else {
        note(reason);
    }
}

pub(crate) fn json(answer: &impl Serialize) -> String {
    serde_json::to_string(answer).expect("an answer has only plain values")
}

/// On several lines, for a person to read.
pub(crate) fn json_lines(answer: &impl Serialize) -> String {
    serde_json::to_string_pretty(answer).expect("an answer has only plain values")
}

pub(crate) fn has_colors() -> bool {
    io::stdout().is_terminal()
        && env::var_os("NO_COLOR").is_none()
        && env::var_os("TERM").is_none_or(|terminal| terminal != "dumb")
}
