//! What a report says, whatever its format is.

use std::collections::BTreeSet;

#[derive(Default)]
pub(crate) struct Report {
    pub(crate) files: Vec<FileReport>,
    /// Files outside of the project, which nobody has read.
    pub(crate) refused: Vec<String>,
    /// Files whose places are those of compiled code, without a way back.
    pub(crate) compiled: BTreeSet<String>,
}

pub(crate) struct FileReport {
    /// As it is written in the report.
    pub(crate) path: String,
    pub(crate) statements: Vec<Statement>,
    pub(crate) functions: Vec<Function>,
}

/// Or a line, in a report that has no more than that.
pub(crate) struct Statement {
    pub(crate) line: i64,
    pub(crate) column: Option<i64>,
    pub(crate) end_line: Option<i64>,
    pub(crate) is_hit: bool,
}

pub(crate) struct Function {
    pub(crate) name: String,
    pub(crate) line: i64,
    pub(crate) column: Option<i64>,
    pub(crate) end_line: Option<i64>,
    /// The report counts calls, and this function has none.
    pub(crate) is_never_called: bool,
}

impl Statement {
    /// Whether this is the statement that makes a function, and not a part of it.
    pub(crate) fn creates(&self, function: &Function) -> bool {
        let (Some(own), Some(other)) = (self.column, function.column) else { return false };
        (self.line, own) <= (function.line, other)
            && self.end_line.unwrap_or(self.line) >= function.end_line.unwrap_or(function.line)
    }
}
