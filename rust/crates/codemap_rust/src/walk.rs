//! Goes through a file once and writes down what it finds.

use std::ops::Range;
use std::rc::Rc;

use codemap_facts::{Facts, RuntimeMarker, Scope};
use codemap_text::{Lines, Position, count};
use ra_ap_syntax::{SyntaxKind, SyntaxNode, TextRange, ast, ast::AstNode};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

use crate::complexity::Complexity;
use crate::docs::is_comment;
use crate::items::Reach;

/// The file, a module, a type with its functions, a function, or a macro.
pub(crate) struct Around<'a> {
    /// `Command.find`. Nothing for the file and a module.
    pub(crate) name: String,
    pub(crate) scope: u32,
    pub(crate) symbol: Option<usize>,
    pub(crate) complexity: Complexity,
    /// For the body of an `impl` or a `trait`: the name of the type.
    pub(crate) of_type: Option<&'a str>,
    /// Who may use what is in it, where that isn't written.
    pub(crate) reach: Option<Reach>,
}

/// What a name in a function means, and what is known about it: see `types.rs`.
#[derive(Clone)]
pub(crate) enum Local {
    Variable(Option<Rc<Value>>),
    /// `T` of `fn save<T: Matcher>()`
    TypeParameter(Option<Rc<Value>>),
}

pub(crate) struct Walk<'a> {
    pub(crate) source: &'a str,
    pub(crate) lines: &'a Lines,
    pub(crate) facts: Facts<'a>,
    /// The innermost last. The file is always there.
    pub(crate) around: Vec<Around<'a>>,
    /// The names of all functions and blocks that are open, the innermost last.
    pub(crate) locals: Vec<(&'a str, Local)>,
    /// The first name of the path that brings a type: `std` for `use std::sync::Mutex`,
    /// and `crate` for one of the file.
    pub(crate) origins: FxHashMap<&'a str, &'a str>,
    /// `mod tests { … }`: the modules of the file that are open.
    pub(crate) modules: Vec<&'a str>,
    /// Where the text of the current tree begins in the file. What stands in a macro
    /// has a tree of its own.
    pub(crate) start: i64,
    /// How many macros are around this one.
    pub(crate) macros: u32,
    /// Paths such as `lines::locate` that a row in `imports` stands for.
    pub(crate) named_paths: FxHashSet<String>,
    /// Left of a `=`
    pub(crate) is_write: bool,
    /// In a function with `self: Pin<&mut Self>`.
    pub(crate) is_pinned: bool,
}

impl<'a> Walk<'a> {
    pub(crate) fn new(source: &'a str, lines: &'a Lines) -> Self {
        let mut walk = Self {
            source,
            lines,
            facts: Facts::default(),
            around: Vec::new(),
            locals: Vec::new(),
            origins: FxHashMap::default(),
            modules: Vec::new(),
            start: 0,
            macros: 0,
            named_paths: FxHashSet::default(),
            is_write: false,
            is_pinned: false,
        };
        walk.push("module", None, None, (1, lines.count()));
        walk
    }

    pub(crate) fn file(mut self, root: &SyntaxNode) -> Facts<'a> {
        self.find_origins(root);
        self.children(root);
        self.find_types();
        self.facts
    }

    /// An `impl` may stand in front of its type.
    fn find_types(&mut self) {
        let types = self.facts.symbols.iter().enumerate().filter(|(_, symbol)| {
            matches!(symbol.kind, "struct" | "enum" | "union" | "type" | "trait")
        });
        let types: FxHashMap<_, _> =
            types.map(|(at, symbol)| ((symbol.name, symbol.scope), at)).collect();
        for one in &mut self.facts.implementations {
            one.symbol = types.get(&(one.name, one.scope)).copied();
        }
    }

    pub(crate) fn push(
        &mut self,
        kind: &'static str,
        owner: Option<&'a str>,
        symbol: Option<usize>,
        (line_start, line_end): (u32, u32),
    ) {
        let scope = count(self.facts.scopes.len());
        let parent = self.around.last();
        let name = match (parent, owner) {
            // A function in another one, or in a type.
            (Some(parent), Some(owner)) if !parent.name.is_empty() && kind != "class" => {
                format!("{}.{owner}", parent.name)
            }
            (_, Some(_)) if kind == "namespace" => String::new(),
            (_, owner) => owner.unwrap_or_default().to_owned(),
        };
        let parent = parent.map(|outer| outer.scope);
        self.facts.scopes.push(Scope { kind, parent, line_start, line_end, owner });
        let complexity = Complexity::default();
        self.around.push(Around { name, scope, symbol, complexity, of_type: None, reach: None });
    }

    pub(crate) fn here(&mut self) -> &mut Around<'a> {
        self.around.last_mut().expect("the file is always there")
    }

    pub(crate) fn innermost(&self) -> &Around<'a> {
        self.around.last().expect("the file is always there")
    }

    /// The type of the `impl` that is around, with its scope.
    pub(crate) fn own_type(&self) -> Option<(&'a str, u32)> {
        self.around.iter().rev().find_map(|around| Some((around.of_type?, around.scope)))
    }

    /// The place in the file. What was put around a text to read it has none.
    pub(crate) fn range(&self, range: TextRange) -> Range<usize> {
        let place = |at: ra_ap_syntax::TextSize| {
            let at = self.start + i64::from(u32::from(at));
            usize::try_from(at).unwrap_or(0).min(self.source.len())
        };
        place(range.start())..place(range.end())
    }

    pub(crate) fn text(&self, range: TextRange) -> &'a str {
        &self.source[self.range(range)]
    }

    pub(crate) fn text_of(&self, node: &impl AstNode) -> &'a str {
        self.text(node.syntax().text_range())
    }

    /// `type` for `r#type`
    pub(crate) fn name_at(&self, range: TextRange) -> (&'a str, TextRange) {
        let name = self.text(range);
        name.strip_prefix("r#").map_or((name, range), |plain| {
            let start = range.end() - ra_ap_syntax::TextSize::of(plain);
            (plain, TextRange::new(start, range.end()))
        })
    }

    pub(crate) fn name_of(&self, name: &ast::Name) -> &'a str {
        self.name_at(name.syntax().text_range()).0
    }

    pub(crate) fn name_of_ref(&self, name: &ast::NameRef) -> &'a str {
        self.name_at(name.syntax().text_range()).0
    }

    pub(crate) fn line(&self, at: usize) -> u32 {
        self.lines.line(count(at))
    }

    pub(crate) fn columns(&self, range: TextRange) -> (Position, u32) {
        let Range { start, end } = self.range(range);
        self.lines.columns(count(start), count(end))
    }

    /// From the first word of an item, attributes and all, to its end.
    pub(crate) fn lines_of(&self, item: &SyntaxNode) -> (u32, u32) {
        let first = item.children_with_tokens().find(|part| !is_comment(part.kind()));
        let start = first.map_or_else(|| item.text_range(), |first| first.text_range()).start();
        let Range { start, end } = self.range(TextRange::new(start, item.text_range().end()));
        (self.line(start), self.line(end.saturating_sub(1).max(start)))
    }

    pub(crate) fn mark(&mut self, kind: &'static str, range: TextRange, detail: Option<&'a str>) {
        let (at, end) = self.columns(range);
        let scope = self.innermost().scope;
        let detail = detail.map(Into::into);
        self.facts.runtime_markers.push(RuntimeMarker { kind, at, end, detail, scope });
    }

    /// Nothing for a name that isn't one of the function.
    pub(crate) fn local(&self, name: &str) -> Option<&Local> {
        self.locals.iter().rev().find(|(local, _)| *local == name).map(|(_, local)| local)
    }

    /// The names that `read` binds end with it.
    pub(crate) fn block(&mut self, read: impl FnOnce(&mut Self)) {
        let before = self.locals.len();
        read(self);
        self.locals.truncate(before);
    }

    /// A function in another one belongs to the numbers of both.
    pub(crate) fn count(&mut self, add: impl Fn(&mut Complexity)) {
        self.around.iter_mut().for_each(|around| add(&mut around.complexity));
    }

    pub(crate) fn nested(&mut self, read: impl FnOnce(&mut Self)) {
        self.count(Complexity::enter);
        self.block(read);
        self.count(Complexity::leave);
    }

    pub(crate) fn branch(&mut self) {
        self.count(|complexity| {
            complexity.branches += 1;
            complexity.structure();
        });
    }

    pub(crate) fn children(&mut self, node: &SyntaxNode) {
        for child in node.children() {
            self.node(&child);
        }
    }

    pub(crate) fn maybe(&mut self, node: Option<&impl AstNode>) {
        if let Some(node) = node {
            self.node(node.syntax());
        }
    }

    pub(crate) fn node(&mut self, node: &SyntaxNode) {
        if ast::Item::can_cast(node.kind()) {
            self.item(node);
        } else if !self.expression(node) {
            match node.kind() {
                SyntaxKind::PATH => {
                    let path = ast::Path::cast(node.clone()).expect("asked for its kind");
                    self.path(&path, if is_type(node) { "type" } else { "value" });
                }
                // The words of an attribute belong to its item, and the rest names nothing.
                SyntaxKind::ATTR | SyntaxKind::VISIBILITY => {}
                kind if ast::Pat::can_cast(kind) => {
                    self.pattern(&ast::Pat::cast(node.clone()).expect("asked for its kind"), None);
                }
                _ => self.children(node),
            }
        }
    }
}

/// Whether a path stands where only a type or a trait can.
fn is_type(path: &SyntaxNode) -> bool {
    path.parent().is_some_and(|parent| parent.kind() == SyntaxKind::PATH_TYPE)
}
