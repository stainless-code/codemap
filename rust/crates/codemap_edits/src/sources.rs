//! The files of the project as they are now, and what the tree of one says.

use std::cell::RefCell;
use std::fs;
use std::path::Path;
use std::rc::Rc;

use codemap_js::oxc::ast::AstKind;
use codemap_js::oxc::ast::ast::{Statement, VariableDeclarationKind};
use codemap_js::oxc::ast_visit::Visit;
use codemap_js::oxc::span::{GetSpan, Span};
use codemap_js::{Allocator, Source};
use rustc_hash::FxHashMap;

/// Nothing if it can't be read. Bytes that are no text become U+FFFD, as in the
/// index. It leaves out files with 16 bits for each letter, but the compiler
/// reads them, so they can use a symbol.
pub(crate) fn read_text(root: &Path, file: &str) -> Option<String> {
    let path = root.join(file);
    // A pipe would be read forever.
    let is_file = path.metadata().is_ok_and(|found| found.is_file());
    let bytes = if is_file { fs::read(path).ok()? } else { return None };
    let wide = |unit: fn([u8; 2]) -> u16| {
        let units = bytes.as_chunks::<2>().0.iter().map(|two| unit(*two));
        char::decode_utf16(units).map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)).collect()
    };
    Some(match bytes.as_slice() {
        [0xff, 0xfe, ..] => wide(u16::from_le_bytes),
        [0xfe, 0xff, ..] => wide(u16::from_be_bytes),
        bytes => String::from_utf8_lossy(bytes).into_owned(),
    })
}

/// Remembers the trees of the few files that are asked about several times.
pub(crate) struct Sources<'a> {
    arena: &'a Allocator,
    root: &'a Path,
    trees: RefCell<FxHashMap<String, Option<Rc<Source<'a>>>>>,
}

impl<'a> Sources<'a> {
    pub(crate) fn new(arena: &'a Allocator, root: &'a Path) -> Self {
        Self { arena, root, trees: RefCell::default() }
    }

    pub(crate) const fn root(&self) -> &'a Path {
        self.root
    }

    pub(crate) fn text(&self, file: &str) -> Option<String> {
        read_text(self.root, file)
    }

    /// Nothing if it can't be read, or for a file in another language.
    pub(crate) fn tree(&self, file: &str) -> Option<Rc<Source<'a>>> {
        if let Some(known) = self.trees.borrow().get(file) {
            return known.clone();
        }
        let text = self.text(file).map(|text| self.arena.alloc_str(&text));
        let tree = text.and_then(|text| Source::read(self.arena, file, text)).map(Rc::new);
        self.trees.borrow_mut().insert(file.to_owned(), tree.clone());
        tree
    }

    /// Whether the names of the file are its own. A file that can't be read may
    /// share them.
    pub(crate) fn has_own_names(&self, file: &str) -> bool {
        self.tree(file).is_some_and(|tree| tree.program.body.iter().any(is_module_statement))
    }
}

pub(crate) const fn is_module_statement(statement: &Statement) -> bool {
    matches!(
        statement,
        Statement::ImportDeclaration(_)
            | Statement::ExportDeclaration(_)
            | Statement::ExportNamedDeclaration(_)
            | Statement::ExportFromDeclaration(_)
            | Statement::ExportDefaultDeclaration(_)
            | Statement::ExportAllDeclaration(_)
            | Statement::TSExportAssignment(_)
            | Statement::TSImportEqualsDeclaration(_)
    )
}

/// What is around a declaration, which the index doesn't know.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Around {
    /// The braces, the `switch` or the `for` that a `let` ends with. The index
    /// has only the scopes of functions.
    pub(crate) block: Option<Span>,
    /// `constructor(private name)` also declares a property.
    pub(crate) is_property: bool,
    pub(crate) is_global: bool,
}

/// `line` and `column` are those of the name.
pub(crate) fn around(source: &Source, line: u32, column: u32) -> Around {
    let Some(at) = source.lines.offset(source.text, line, column) else {
        return Around::default();
    };
    let mut look = Look { at, found: Around::default(), is_var: false };
    source.walk(|program| look.visit_program(program));
    if look.is_var {
        look.found.block = None;
    }
    look.found
}

struct Look {
    at: u32,
    found: Around,
    is_var: bool,
}

impl<'a> Visit<'a> for Look {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        let span = kind.span();
        if !contains(span, self.at) {
            return;
        }
        match kind {
            AstKind::FunctionBody(_)
            | AstKind::BlockStatement(_)
            | AstKind::StaticBlock(_)
            | AstKind::SwitchStatement(_)
            | AstKind::ForStatement(_) => self.found.block = Some(span),
            AstKind::VariableDeclaration(variables) => {
                let mut names = variables.declarations.iter().map(|variable| variable.id.span());
                if names.any(|name| contains(name, self.at)) {
                    self.is_var = variables.kind == VariableDeclarationKind::Var;
                }
            }
            AstKind::FormalParameter(parameter) => {
                self.found.is_property |=
                    parameter.has_modifier() && parameter.pattern.span().start == self.at;
            }
            AstKind::TSGlobalDeclaration(_) => self.found.is_global = true,
            _ => {}
        }
    }
}

pub(crate) const fn contains(span: Span, at: u32) -> bool {
    span.start <= at && at < span.end
}

#[cfg(test)]
mod tests {
    use super::*;

    fn look(code: &str) -> (Option<String>, Around) {
        let (before, after) = code.split_once('|').unwrap();
        let line = codemap_text::count(before.matches('\n').count()) + 1;
        let column = codemap_text::js::utf16_len(before.rsplit('\n').next().unwrap());
        let text = format!("{before}{after}");
        let arena = Allocator::default();
        let source = Source::read(&arena, "a.ts", &text).unwrap();
        let found = around(&source, line, column);
        (found.block.map(|block| block.source_text(&text).to_owned()), found)
    }

    #[test]
    fn finds_the_block_of_a_name() {
        for (code, block) in [
            ("const |a = 1;", None),
            ("function f() { let é; let |a; }", Some("{ let é; let a; }")),
            ("if (x) { const |a = 1; }", Some("{ const a = 1; }")),
            ("if (x) { var |a = 1; }", None),
            ("var f = () => { let |a; };", Some("{ let a; }")),
            ("for (let |i = 0;;) {}", Some("for (let i = 0;;) {}")),
            ("switch (x) { case 1: let |a; }", Some("switch (x) { case 1: let a; }")),
            ("class A { static { let |a; } }", Some("static { let a; }")),
            ("{ const { |a } = b; }", Some("{ const { a } = b; }")),
        ] {
            assert_eq!(look(code).0.as_deref(), block, "{code}");
        }
    }

    #[test]
    fn knows_properties_and_global_names() {
        assert!(look("class A { constructor(private |a = 1) {} }").1.is_property);
        assert!(!look("class A { constructor(private a = |b) {} }").1.is_property);
        assert!(!look("class A { constructor(|a) {} }").1.is_property);
        assert!(look("declare global { interface |A {} }").1.is_global);
        assert!(!look("declare module 'x' { interface |A {} }").1.is_global);
    }
}
