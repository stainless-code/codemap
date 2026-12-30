use std::fmt::Display;
use std::io::{self, Write};

/// A reader such as `head` may stop early, which is no failure.
pub(crate) fn print(line: impl Display) {
    drop(writeln!(io::stdout(), "{line}"));
}

pub(crate) fn note(line: impl Display) {
    drop(writeln!(io::stderr(), "{line}"));
}
