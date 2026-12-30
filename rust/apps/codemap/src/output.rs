use std::fmt::Display;
use std::io::{self, Write};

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
