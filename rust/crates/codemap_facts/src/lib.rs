//! What one file holds, before it becomes rows: for languages whose crate goes
//! through the code itself, so for Python, Go and Rust. References between facts are
//! places in the lists.

mod copied;
mod rows;
mod way;

use std::borrow::Cow;
use std::ops::Range;

pub use copied::TokenList;
pub use way::{Way, method_step};

use codemap_text::{CloneTokens, Lines, Marker, Position, Tags, js};

/// The `kind` of an export that others can take, but aren't meant to.
pub const INTERNAL: &str = "internal";

/// What one file holds, apart from its rows.
#[derive(Debug)]
pub struct Extracted {
    /// The first syntax error.
    pub failure: Option<String>,
    /// If they were asked for.
    pub clone_tokens: Option<CloneTokens>,
    /// Notes such as `TODO:` in comments, not in other texts.
    pub markers: Vec<Marker>,
}

/// A symbol of a text that the index doesn't hold.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Declared {
    pub name: String,
    pub kind: &'static str,
    pub line_start: u32,
    pub line_end: u32,
    pub name_line: u32,
    pub name_column: u32,
    /// Not at the top level.
    pub is_in_scope: bool,
    /// A function or a method.
    pub has_body: bool,
}

#[derive(Debug, Default)]
pub struct Facts<'a> {
    pub errors: Vec<ParseError>,
    pub symbols: Vec<Symbol<'a>>,
    pub scopes: Vec<Scope<'a>>,
    pub params: Vec<Param<'a>>,
    pub decorators: Vec<Decorator<'a>>,
    pub bases: Vec<Base<'a>>,
    pub implementations: Vec<Implementation<'a>>,
    pub calls: Vec<Call<'a>>,
    pub awaits: Vec<Await<'a>>,
    pub tries: Vec<Try<'a>>,
    pub runtime_markers: Vec<RuntimeMarker<'a>>,
    pub imports: Vec<Import<'a>>,
    pub names: Vec<ImportedName<'a>>,
    pub exports: Vec<Export<'a>>,
    pub references: Vec<Reference<'a>>,
    pub dynamic_imports: Vec<DynamicImport<'a>>,
    pub suites: Vec<Suite<'a>>,
    pub metrics: Metrics,
    /// Files that this one needs, and the `kind` of the link, for a language that knows
    /// them once a file is read.
    pub dependencies: Vec<(String, &'static str)>,
    /// Importing the file does more than to give names to things.
    pub has_side_effects: bool,
}

impl Facts<'_> {
    /// Why the rows may not be all there is.
    pub fn failure(&self) -> Option<String> {
        self.errors.first().map(|error| format!("syntax error: {}", error.message))
    }

    pub fn declared(&self) -> Vec<Declared> {
        let declared = self.symbols.iter().map(|symbol| Declared {
            name: symbol.name.to_owned(),
            kind: symbol.kind,
            line_start: symbol.line_start,
            line_end: symbol.line_end,
            name_line: symbol.name_at.line,
            name_column: symbol.name_at.column,
            is_in_scope: symbol.scope != 0,
            has_body: symbol.function.is_some(),
        });
        declared.collect()
    }
}

/// Notes such as `TODO:` in these places, which are in the order of the text. None
/// is in another one.
pub fn notes(source: &str, lines: &Lines, places: &[Range<u32>], tags: Tags) -> Vec<Marker> {
    let mut markers = codemap_text::markers_with(source, tags);
    markers.retain(|marker| {
        let at = lines.offset(source, marker.line_number, marker.column_start);
        at.is_some_and(|at| {
            let next = places.partition_point(|place| place.start <= at);
            next > 0 && places[next - 1].contains(&at)
        })
    });
    markers
}

#[derive(Clone, Debug)]
pub struct ParseError {
    pub line: u32,
    pub column: u32,
    pub message: String,
    /// Where the part ends that can't be read, if the rest of the file is known.
    pub line_end: Option<u32>,
}

#[derive(Debug)]
pub struct Symbol<'a> {
    pub name: &'a str,
    pub kind: &'static str,
    pub line_start: u32,
    pub line_end: u32,
    pub signature: String,
    pub doc: Option<String>,
    /// Of a constant, if it is a plain one.
    pub value: Option<String>,
    /// What a field or a variable holds, in the words of the language.
    pub value_type: Option<String>,
    pub parent: Option<&'a str>,
    pub name_at: Position,
    pub name_end: u32,
    /// The scope that it is declared in.
    pub scope: u32,
    /// For a class and what is in it: the scope of its body.
    pub class_scope: Option<u32>,
    /// Others may use it: a name of the module without `_`, or one in `__all__`.
    pub is_public: bool,
    /// Of a method that only an interface has.
    pub return_type: Option<&'a str>,
    pub function: Option<Function<'a>>,
}

#[derive(Debug, Default)]
pub struct Function<'a> {
    pub params: usize,
    pub return_type: Option<&'a str>,
    pub is_async: bool,
    pub is_generator: bool,
    pub complexity: u32,
    pub cognitive: u32,
    pub nesting: u32,
    pub body_hash: Option<String>,
}

#[derive(Debug)]
pub struct Scope<'a> {
    pub kind: &'static str,
    pub parent: Option<u32>,
    pub line_start: u32,
    pub line_end: u32,
    /// A function or a class. In Go, that of the file is its package.
    pub owner: Option<&'a str>,
}

#[derive(Debug)]
pub struct Param<'a> {
    pub function: &'a str,
    pub function_kind: &'static str,
    pub position: usize,
    pub name: &'a str,
    pub annotation: Option<&'a str>,
    pub default: Option<&'a str>,
    /// `*args` and `**kwargs`
    pub is_rest: bool,
    pub at: Position,
    pub end: u32,
}

#[derive(Debug)]
pub struct Decorator<'a> {
    pub symbol: usize,
    pub target_kind: &'static str,
    pub name: &'a str,
    pub at: Position,
    pub args: Option<&'a str>,
}

#[derive(Debug)]
pub struct Base<'a> {
    pub class: usize,
    /// `extends` or `implements`
    pub relation: &'static str,
    /// `Model` of `models.Model`
    pub name: &'a str,
    pub qualified: Option<&'a str>,
    pub type_args: Option<&'a str>,
}

/// `impl Display for Store` of Rust. It stands apart from its type, which may be one
/// of another file.
#[derive(Debug)]
pub struct Implementation<'a> {
    /// `Store`
    pub name: &'a str,
    /// The type, if it is one of the file.
    pub symbol: Option<usize>,
    pub line: u32,
    /// The scope that it stands in, and that of its body.
    pub scope: u32,
    pub class_scope: u32,
    /// `Display` of `fmt::Display`
    pub base: &'a str,
    pub qualified: Option<&'a str>,
    pub type_args: Option<&'a str>,
}

#[derive(Debug)]
pub struct Call<'a> {
    pub caller: Option<usize>,
    /// `Client.send`
    pub caller_path: String,
    pub callee: String,
    /// The class of `self`, if that is what the call begins with.
    pub own_class: Option<u32>,
    pub at: Position,
    pub end: u32,
    /// Unknown with `*args` or `**kwargs`.
    pub args: Option<usize>,
    pub is_method: bool,
    /// Where the search for the first name begins. Nothing if it is a variable of
    /// the function: nobody knows what it holds.
    pub scope: Option<u32>,
    pub caller_name: &'a str,
    /// What is known about the object, in the words of the language. See
    /// `codemap_go/src/values.rs`.
    pub receiver: Option<String>,
    /// `new Store()`. In Python and Go, it looks like any other call.
    pub is_constructor: bool,
    /// pytest makes the call, for a parameter with the name of a fixture.
    pub is_fixture: bool,
}

#[derive(Debug)]
pub struct Await<'a> {
    pub caller_path: String,
    pub expression: &'a str,
    pub callee: Option<String>,
    pub at: Position,
    pub in_loop: bool,
    pub in_try: bool,
    pub scope: u32,
}

#[derive(Debug)]
#[expect(clippy::struct_excessive_bools, reason = "each one is a column")]
pub struct Try<'a> {
    pub scope: u32,
    pub line_start: u32,
    pub line_end: u32,
    pub has_except: bool,
    pub name: Option<&'a str>,
    pub raises_again: bool,
    pub only_logs: bool,
    pub is_empty: bool,
    pub has_finally: bool,
}

#[derive(Debug)]
pub struct RuntimeMarker<'a> {
    pub kind: &'static str,
    pub at: Position,
    pub end: u32,
    pub detail: Option<Cow<'a, str>>,
    pub scope: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImportKind {
    /// It loads its file at once.
    Import,
    /// In a function, so it loads its file only when that runs.
    Lazy,
    /// `mod lines;` in Rust: the file is a part of the crate, which says nothing about
    /// who uses it.
    Mod,
}

#[derive(Clone, Debug)]
pub struct Import<'a> {
    /// As it is written, `..models`, or with the module that a name turned out to
    /// be: `..models.user` for `from ..models import user`.
    pub source: Cow<'a, str>,
    /// JSON
    pub names: String,
    pub kind: ImportKind,
    /// Below `if TYPE_CHECKING:`
    pub is_type_only: bool,
    pub line_start: u32,
    pub line_end: u32,
    /// The file that it leads to, if reading this one was enough to know it.
    pub target: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ImportedName<'a> {
    pub import: usize,
    pub name: &'a str,
    pub name_at: Position,
    pub name_end: u32,
    pub local: &'a str,
    pub at: Position,
    pub end: u32,
    /// Where `local` stands in the text.
    pub start: u32,
    /// `named`, or `namespace` for a module and for `*`.
    pub kind: &'static str,
}

/// A name that others can take from the module.
#[derive(Debug)]
pub struct Export<'a> {
    pub name: &'a str,
    pub kind: &'static str,
    pub at: Position,
    pub end: u32,
    /// Of an import.
    pub source: Option<Cow<'a, str>>,
    /// Its name there. Nothing for a whole module.
    pub imported: Option<&'a str>,
    pub is_type_only: bool,
}

/// Where a name stands that leads out of the function. The variables of a
/// function are its own business.
#[derive(Debug)]
pub struct Reference<'a> {
    pub name: &'a str,
    pub at: Position,
    pub end: u32,
    /// `value`, `type` in an annotation, or `member` behind a dot.
    pub kind: &'static str,
    pub scope: u32,
    pub is_write: bool,
    /// The package of Go in front of the next one, `http` of `http.Get`.
    pub is_qualifier: bool,
    /// `send` for the `api` in `patch.object(api, "send")`.
    pub taken: Option<&'a str>,
    /// For a member that nobody calls there, `h.list` in `handle("/", h.list)`: what is
    /// known about its object, as in [`Call::receiver`].
    pub receiver: Option<String>,
}

#[derive(Debug)]
pub struct DynamicImport<'a> {
    pub at: Position,
    /// The name of a module, `/tools/run.py` for a file from the root, or a
    /// `codemap_text::LoadPattern` as JSON.
    pub source: Cow<'a, str>,
    /// `literal`, `expression` or `pattern`.
    pub kind: &'static str,
    pub in_async: bool,
    pub scope: u32,
}

/// A test, or a class with some.
#[derive(Debug)]
pub struct Suite<'a> {
    pub name: &'a str,
    pub line_start: u32,
    pub line_end: u32,
    pub parent: Option<usize>,
    pub is_class: bool,
    pub is_skipped: bool,
    pub is_conditional: bool,
    pub framework: &'static str,
}

#[derive(Debug, Default)]
pub struct Metrics {
    pub total: u32,
    pub blank: u32,
    /// Comments and docstrings that have a line of their own.
    pub comment: u32,
}

impl Metrics {
    pub fn count_lines(
        &mut self,
        source: &str,
        lines: &Lines,
        comments: &[Range<u32>],
        docstrings: &[Range<u32>],
    ) {
        self.total = lines.count();
        let mut is_text = vec![false; self.total as usize + 1];
        for docstring in docstrings {
            let last = lines.line(docstring.end);
            is_text[lines.line(docstring.start) as usize..=last as usize].fill(true);
        }
        for comment in comments {
            let line = lines.line(comment.start);
            let column = lines.column(line, comment.start);
            is_text[line as usize] |= js::trim(lines.before(source, line, column)).is_empty();
        }
        for ((start, end), is_text) in lines.ranges().zip(&is_text[1..]) {
            if js::trim(&source[start..end]).is_empty() {
                self.blank += 1;
            } else if *is_text {
                self.comment += 1;
            }
        }
    }
}
