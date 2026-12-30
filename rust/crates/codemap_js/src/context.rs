use codemap_text::{Lines, Position, js};
use oxc::allocator::{Address, Allocator};
use oxc::ast::Comment;
use oxc::span::Span;
use oxc::str::JSStr;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::jsdoc::JsDocs;
use crate::rows::{CallRow, FileRows, Provenance, ScopeKind, SymbolRow};
use crate::scopes::Scopes;
use crate::test_loaders::Mock;
use crate::this_class::ThisClasses;
use crate::value_type::{Root, ValueType};
use crate::value_types::Names;

/// What the extractors share while one walk goes over the file.
pub(crate) struct Context<'a> {
    pub arena: &'a Allocator,
    pub source: &'a str,
    pub path: &'a str,
    pub lines: Lines,
    pub comments: &'a [Comment],
    pub docs: JsDocs<'a>,
    pub has_jsx: bool,
    pub exported: FxHashSet<&'a str>,
    pub default_exported: FxHashSet<&'a str>,
    pub rows: FileRows<'a>,
    pub scopes: Scopes<'a>,
    pub this_class: ThisClasses,
    pub functions: FxHashMap<Address, FunctionNotes<'a>>,
    /// The symbols of class fields that hold something else than a function.
    pub fields_with_value: FxHashMap<Address, u32>,
    /// What the parameter of a callback given to `.then()` holds.
    pub then_values: FxHashMap<Address, ValueType<'a>>,
    pub mocks: Vec<Mock<'a>>,
    /// It has an import or an export.
    pub is_module: bool,
}

/// What an extractor found out about a function before the walk gets there.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct FunctionNotes<'a> {
    pub symbol: Option<u32>,
    pub named: Option<NamedFunction<'a>>,
    /// Something else opens its scope.
    pub has_scope: bool,
    /// The function of a class member: `this` is the class.
    pub keeps_this: bool,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct NamedFunction<'a> {
    pub name: &'a str,
    pub line_start: u32,
    pub line_end: u32,
    pub symbol: u32,
    pub member: Option<MemberKind>,
    pub is_inside_wrapper: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemberKind {
    Method,
    Getter,
    Setter,
}

impl<'a> Context<'a> {
    pub(crate) fn notes(&self, function: Address) -> FunctionNotes<'a> {
        self.functions.get(&function).copied().unwrap_or_default()
    }

    pub(crate) fn note(&mut self, function: Address) -> &mut FunctionNotes<'a> {
        self.functions.entry(function).or_default()
    }

    /// Where a name is written. With a type or a `?` behind it, the TypeScript
    /// version counts the letters of the name, which matters for `\u0061`.
    pub(crate) fn name_columns(
        &self,
        name: &str,
        span: Span,
        is_followed: bool,
    ) -> (Position, u32) {
        if is_followed {
            let start = self.lines.position(span.start);
            return (start, start.column + js::utf16_len(name));
        }
        columns(&self.lines, span)
    }

    pub(crate) fn text(&self, span: Span) -> &'a str {
        span.source_text(self.source)
    }

    pub(crate) fn keep(&self, text: &str) -> &'a str {
        self.arena.alloc_str(text)
    }

    /// A lone half of a surrogate pair becomes U+FFFD, as in the index.
    pub(crate) fn string(&self, text: JSStr<'a>) -> &'a str {
        crate::source::string(self.arena, text)
    }

    pub(crate) fn names_here(&self) -> Names<'a, 'a> {
        let own = self.this_class.current();
        Names {
            this: own.map(|own| Root::This { scope: own.scope_id, is_static: own.is_static }),
            inside: None,
            knows_mocks: true,
        }
    }

    pub(crate) fn symbol_index(&self) -> u32 {
        codemap_text::count(self.rows.symbols.len())
    }

    pub(crate) fn symbol_mut(&mut self, index: u32) -> &mut SymbolRow<'a> {
        &mut self.rows.symbols[index as usize]
    }

    /// Something runs as soon as the module loads. A function without a name may
    /// be called right away, so it counts.
    pub(crate) fn note_side_effect(&mut self) {
        if self.rows.has_side_effects {
            return;
        }
        let mut scope_id = self.scopes.lookup_id();
        while scope_id != 0 {
            let scope = self.scopes.row(scope_id);
            if !matches!(scope.kind, ScopeKind::Namespace | ScopeKind::Block)
                && scope.owner_symbol_name.is_some()
                && !self.scopes.is_member_function(scope_id)
            {
                return;
            }
            scope_id = scope.parent_local_id.unwrap_or(0);
        }
        self.rows.has_side_effects = true;
    }

    /// A function in an object or a field exists each time its owner runs.
    pub(crate) fn record_creation(&mut self, symbol: u32) {
        let Some(creator) = self.scopes.caller() else { return };
        let row = &self.rows.symbols[symbol as usize];
        let call = CallRow {
            caller_name: creator.name,
            caller_scope: self.scopes.path(self.arena),
            callee_name: row.name,
            line_start: row.name_line.unwrap_or(row.line_start),
            column_start: row.name_column_start,
            column_end: row.name_column_end,
            args_count: None,
            is_method_call: false,
            is_constructor_call: false,
            is_optional_chain: false,
            is_optional_member: false,
            provenance: Provenance::Creates,
            caller_symbol_index: creator.symbol,
            this_class: None,
            scope_local_id: None,
            receiver_type: None,
        };
        self.rows.calls.push(call);
    }
}

/// The first line of a span, with the columns of both ends in it.
pub(crate) fn columns(lines: &Lines, span: Span) -> (Position, u32) {
    lines.columns(span.start, span.end)
}
