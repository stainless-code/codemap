//! What one file holds, before it becomes rows. References between facts are
//! places in the lists.

use std::borrow::Cow;

use codemap_text::{Lines, Position, js};
use ruff_text_size::{TextRange, TextSize};

#[derive(Debug, Default)]
pub(crate) struct Facts<'a> {
    pub(crate) errors: Vec<ParseError>,
    pub(crate) symbols: Vec<Symbol<'a>>,
    pub(crate) scopes: Vec<Scope<'a>>,
    pub(crate) params: Vec<Param<'a>>,
    pub(crate) decorators: Vec<Decorator<'a>>,
    pub(crate) bases: Vec<Base<'a>>,
    pub(crate) calls: Vec<Call<'a>>,
    pub(crate) awaits: Vec<Await<'a>>,
    pub(crate) tries: Vec<Try<'a>>,
    pub(crate) runtime_markers: Vec<RuntimeMarker<'a>>,
    pub(crate) imports: Vec<Import<'a>>,
    pub(crate) names: Vec<ImportedName<'a>>,
    pub(crate) exports: Vec<Export<'a>>,
    pub(crate) references: Vec<Reference<'a>>,
    pub(crate) dynamic_imports: Vec<DynamicImport<'a>>,
    pub(crate) suites: Vec<Suite<'a>>,
    pub(crate) metrics: Metrics,
    /// Importing the file does more than to give names to things.
    pub(crate) has_side_effects: bool,
    pub(crate) docstrings: Vec<TextRange>,
}

#[derive(Debug)]
pub(crate) struct ParseError {
    pub(crate) line: u32,
    pub(crate) column: u32,
    pub(crate) message: String,
}

#[derive(Debug)]
pub(crate) struct Symbol<'a> {
    pub(crate) name: &'a str,
    pub(crate) kind: &'static str,
    pub(crate) line_start: u32,
    pub(crate) line_end: u32,
    pub(crate) signature: String,
    pub(crate) doc: Option<String>,
    /// Of a constant, if it is a plain one.
    pub(crate) value: Option<String>,
    pub(crate) parent: Option<&'a str>,
    pub(crate) name_at: Position,
    pub(crate) name_end: u32,
    /// The scope that it is declared in.
    pub(crate) scope: u32,
    /// For a class and what is in it: the scope of its body.
    pub(crate) class_scope: Option<u32>,
    /// Others may use it: a name of the module without `_`, or one in `__all__`.
    pub(crate) is_public: bool,
    pub(crate) function: Option<Function<'a>>,
}

#[derive(Debug, Default)]
pub(crate) struct Function<'a> {
    pub(crate) params: usize,
    pub(crate) return_type: Option<&'a str>,
    pub(crate) is_async: bool,
    pub(crate) is_generator: bool,
    pub(crate) complexity: u32,
    pub(crate) cognitive: u32,
    pub(crate) nesting: u32,
    pub(crate) body_hash: Option<String>,
}

#[derive(Debug)]
pub(crate) struct Scope<'a> {
    pub(crate) kind: &'static str,
    pub(crate) parent: Option<u32>,
    pub(crate) line_start: u32,
    pub(crate) line_end: u32,
    pub(crate) owner: Option<&'a str>,
}

#[derive(Debug)]
pub(crate) struct Param<'a> {
    pub(crate) function: &'a str,
    pub(crate) function_kind: &'static str,
    pub(crate) position: usize,
    pub(crate) name: &'a str,
    pub(crate) annotation: Option<&'a str>,
    pub(crate) default: Option<&'a str>,
    /// `*args` and `**kwargs`
    pub(crate) is_rest: bool,
    pub(crate) at: Position,
    pub(crate) end: u32,
}

#[derive(Debug)]
pub(crate) struct Decorator<'a> {
    pub(crate) symbol: usize,
    pub(crate) target_kind: &'static str,
    pub(crate) name: &'a str,
    pub(crate) at: Position,
    pub(crate) args: Option<&'a str>,
}

#[derive(Debug)]
pub(crate) struct Base<'a> {
    pub(crate) class: usize,
    /// `Model` of `models.Model`
    pub(crate) name: &'a str,
    pub(crate) qualified: Option<&'a str>,
    pub(crate) type_args: Option<&'a str>,
}

#[derive(Debug)]
pub(crate) struct Call<'a> {
    pub(crate) caller: Option<usize>,
    /// `Client.send`
    pub(crate) caller_path: String,
    pub(crate) callee: String,
    /// The class of `self`, if that is what the call begins with.
    pub(crate) own_class: Option<u32>,
    pub(crate) at: Position,
    pub(crate) end: u32,
    /// Unknown with `*args` or `**kwargs`.
    pub(crate) args: Option<usize>,
    pub(crate) is_method: bool,
    /// Where the search for the first name begins. Nothing if it is a variable of
    /// the function: nobody knows what it holds.
    pub(crate) scope: Option<u32>,
    pub(crate) caller_name: &'a str,
    /// pytest makes the call, for a parameter with the name of a fixture.
    pub(crate) is_fixture: bool,
}

#[derive(Debug)]
pub(crate) struct Await<'a> {
    pub(crate) caller_path: String,
    pub(crate) expression: &'a str,
    pub(crate) callee: Option<String>,
    pub(crate) at: Position,
    pub(crate) in_loop: bool,
    pub(crate) in_try: bool,
    pub(crate) scope: u32,
}

#[derive(Debug)]
#[expect(clippy::struct_excessive_bools, reason = "each one is a column")]
pub(crate) struct Try<'a> {
    pub(crate) scope: u32,
    pub(crate) line_start: u32,
    pub(crate) line_end: u32,
    pub(crate) has_except: bool,
    pub(crate) name: Option<&'a str>,
    pub(crate) raises_again: bool,
    pub(crate) only_logs: bool,
    pub(crate) is_empty: bool,
    pub(crate) has_finally: bool,
}

#[derive(Debug)]
pub(crate) struct RuntimeMarker<'a> {
    pub(crate) kind: &'static str,
    pub(crate) at: Position,
    pub(crate) end: u32,
    pub(crate) detail: Option<Cow<'a, str>>,
    pub(crate) scope: u32,
}

#[derive(Debug)]
pub(crate) struct Import<'a> {
    /// As it is written, `..models`, or with the module that a name turned out to
    /// be: `..models.user` for `from ..models import user`.
    pub(crate) source: Cow<'a, str>,
    /// JSON
    pub(crate) names: String,
    /// In a function, so it loads its file only when that runs.
    pub(crate) is_lazy: bool,
    /// Below `if TYPE_CHECKING:`
    pub(crate) is_type_only: bool,
    pub(crate) line_start: u32,
    pub(crate) line_end: u32,
}

#[derive(Debug)]
pub(crate) struct ImportedName<'a> {
    pub(crate) import: usize,
    pub(crate) name: &'a str,
    pub(crate) name_at: Position,
    pub(crate) name_end: u32,
    pub(crate) local: &'a str,
    pub(crate) at: Position,
    pub(crate) end: u32,
    /// Where `local` stands in the text.
    pub(crate) start: TextSize,
    /// `named`, or `namespace` for a module and for `*`.
    pub(crate) kind: &'static str,
}

/// A name that others can take from the module.
#[derive(Debug)]
pub(crate) struct Export<'a> {
    pub(crate) name: &'a str,
    pub(crate) kind: &'static str,
    pub(crate) at: Position,
    pub(crate) end: u32,
    /// Of an import.
    pub(crate) source: Option<Cow<'a, str>>,
    /// Its name there. Nothing for a whole module.
    pub(crate) imported: Option<&'a str>,
    pub(crate) is_type_only: bool,
}

/// Where a name stands that leads out of the function. The variables of a
/// function are its own business.
#[derive(Debug)]
pub(crate) struct Reference<'a> {
    pub(crate) name: &'a str,
    pub(crate) at: Position,
    pub(crate) end: u32,
    /// `value`, `type` in an annotation, or `member` behind a dot.
    pub(crate) kind: &'static str,
    pub(crate) scope: u32,
    pub(crate) is_write: bool,
    /// `send` for the `api` in `patch.object(api, "send")`.
    pub(crate) taken: Option<&'a str>,
}

#[derive(Debug)]
pub(crate) struct DynamicImport<'a> {
    pub(crate) at: Position,
    /// The name of a module, or `/tools/run.py` for a file from the root.
    pub(crate) source: Cow<'a, str>,
    pub(crate) is_literal: bool,
    pub(crate) in_async: bool,
    pub(crate) scope: u32,
}

/// A test, or a class with some.
#[derive(Debug)]
pub(crate) struct Suite<'a> {
    pub(crate) name: &'a str,
    pub(crate) line_start: u32,
    pub(crate) line_end: u32,
    pub(crate) parent: Option<usize>,
    pub(crate) is_class: bool,
    pub(crate) is_skipped: bool,
    pub(crate) is_conditional: bool,
    pub(crate) framework: &'static str,
}

#[derive(Debug, Default)]
pub(crate) struct Metrics {
    pub(crate) total: u32,
    pub(crate) blank: u32,
    /// Comments and docstrings that have a line of their own.
    pub(crate) comment: u32,
}

impl Metrics {
    pub(crate) fn count_lines(
        &mut self,
        source: &str,
        lines: &Lines,
        comments: &[TextRange],
        docstrings: &[TextRange],
    ) {
        self.total = lines.count();
        let mut is_text = vec![false; self.total as usize + 1];
        for docstring in docstrings {
            let last = lines.line(docstring.end().to_u32());
            is_text[lines.line(docstring.start().to_u32()) as usize..=last as usize].fill(true);
        }
        for comment in comments {
            let at = comment.start().to_u32();
            let line = lines.line(at);
            let column = lines.column(line, at);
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
