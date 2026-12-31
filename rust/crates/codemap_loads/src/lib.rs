//! What the text of a file says about others that it loads without an import: a
//! worker, a mock, the setup of a test runner, another condition of a package.
//!
//! Each text is read by itself, so a row changes only with its file. Which file a
//! row means is for whoever asks: that changes with every file that comes or goes.

mod code;
mod config;
mod manifest;
mod python;
mod settings;
mod strings;

use rustc_hash::FxHashSet;

pub use code::{is_code, starts_programs};
pub use config::{is_config, loads_of_config};
pub use strings::{Quoted, strings_in};

pub const MANIFEST: &str = "package.json";

/// How `target` is meant.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    /// From the folder of the file: `new URL("./a.ts", import.meta.url)`
    Path,
    /// Or from the folder where the program runs: `fork("./a.ts")`
    ProgramPath,
    /// Any path in a text of code that starts programs.
    Word,
    /// `vi.mock("./a")`
    Mock,
    /// `patch("app.tasks.send")` in Python: a module, or something in one.
    Module,
    /// What a test runner loads for every test.
    Setup,
    /// Another name for a file in a test runner. `name` has it.
    Alias,
    /// One of the files that a `package.json` has for `name`.
    Condition,
    /// The setting `name` of a test runner has a value that only running it tells.
    Unknown,
}

impl Kind {
    /// As in the index.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Path => "path",
            Self::ProgramPath => "program-path",
            Self::Word => "word",
            Self::Mock => "mock",
            Self::Module => "module",
            Self::Setup => "setup",
            Self::Alias => "alias",
            Self::Condition => "condition",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Load {
    pub kind: Kind,
    pub name: Option<String>,
    pub target: String,
    /// The outermost one of a `package.json`, which says the most: `browser` in
    /// `{"browser": {"import": …}}`.
    pub condition: Option<String>,
    /// Not in a `package.json`.
    pub line: Option<u32>,
}

/// `starts_programs` is for code that can start another program, or import
/// something computed: a path in any of its texts can be the one.
pub fn loads_of(path: &str, source: &str, starts_programs: bool) -> Vec<Load> {
    let mut loads = if name_of(path) == MANIFEST {
        manifest::loads(source)
    } else if is_config(path) {
        loads_of_config(path, source)
    } else {
        Vec::new()
    };
    if is_code(path) {
        loads.extend(code::loads(source, starts_programs));
    } else if codemap_text::has_python_ending(path) {
        loads.extend(python::loads(source));
    }
    let mut seen = FxHashSet::default();
    loads.retain(|load| seen.insert((load.kind, load.name.clone(), load.target.clone())));
    loads
}

fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The number of the line, for places that come one after the other.
struct Lines<'a> {
    source: &'a str,
    at: usize,
    line: u32,
}

impl<'a> Lines<'a> {
    const fn of(source: &'a str) -> Self {
        Self { source, at: 0, line: 1 }
    }

    fn line_of(&mut self, place: usize) -> u32 {
        let more = self.source[self.at..place].matches('\n').count();
        self.line = self.line.saturating_add(u32::try_from(more).unwrap_or(u32::MAX));
        self.at = place;
        self.line
    }
}
