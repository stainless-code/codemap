use std::cell::Cell;

use codemap_text::count;
use oxc::allocator::Allocator;
use rustc_hash::FxHashMap;

use crate::rows::{ScopeKind, ScopeRow};

/// The scopes that are open, and the rows of all of them.
#[derive(Debug)]
pub(crate) struct Scopes<'a> {
    open: Vec<OpenScope<'a>>,
    /// The parent of a scope without an open one around it.
    lexical_parent: u32,
    recorded: Vec<Recorded<'a>>,
    /// The field whose value the walk is in, by the scope of its class.
    fields: FxHashMap<u32, Field<'a>>,
}

#[derive(Debug, Clone)]
struct OpenScope<'a> {
    name: &'a str,
    local_id: u32,
    is_member: bool,
    path: Cell<Option<&'a str>>,
}

#[derive(Debug)]
struct Recorded<'a> {
    row: ScopeRow<'a>,
    symbol: Option<u32>,
    /// An unnamed function that is the value of this field.
    field: Option<&'a str>,
    is_member: bool,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Field<'a> {
    name: &'a str,
    pub symbol: u32,
    pub has_function: bool,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Caller<'a> {
    pub name: &'a str,
    pub symbol: Option<u32>,
}

/// The open scopes outside of `declare global`.
#[derive(Debug)]
pub(crate) struct OuterScopes<'a> {
    open: Vec<OpenScope<'a>>,
    lexical_parent: u32,
}

pub(crate) struct NewScope<'a> {
    pub name: &'a str,
    pub kind: ScopeKind,
    pub line_start: u32,
    pub line_end: u32,
    pub is_member: bool,
}

impl<'a> Scopes<'a> {
    pub(crate) fn new() -> Self {
        let module = ScopeRow {
            local_id: 0,
            kind: ScopeKind::Module,
            parent_local_id: None,
            line_start: 1,
            line_end: 1,
            owner_symbol_name: None,
        };
        Self {
            open: Vec::new(),
            lexical_parent: 0,
            recorded: vec![Recorded { row: module, symbol: None, field: None, is_member: false }],
            fields: FxHashMap::default(),
        }
    }

    pub(crate) fn push(&mut self, kind: ScopeKind, name: &'a str, lines: (u32, u32)) {
        let (line_start, line_end) = lines;
        self.push_scope(&NewScope { name, kind, line_start, line_end, is_member: false });
    }

    pub(crate) fn push_scope(&mut self, new: &NewScope<'a>) {
        let &NewScope { name, kind, line_start, line_end, is_member } = new;
        let parent = self.lookup_id();
        let local_id = count(self.recorded.len());
        self.open.push(OpenScope { name, local_id, is_member, path: Cell::new(None) });
        let is_value = name.is_empty() && matches!(kind, ScopeKind::Arrow | ScopeKind::Function);
        let field = self.fields.get_mut(&parent).filter(|_| is_value).map(|field| {
            field.has_function = true;
            *field
        });
        let row = ScopeRow {
            local_id,
            kind,
            parent_local_id: Some(parent),
            line_start,
            line_end,
            owner_symbol_name: (!name.is_empty()).then_some(name),
        };
        self.recorded.push(Recorded {
            row,
            symbol: field.map(|field| field.symbol),
            field: field.map(|field| field.name),
            is_member,
        });
    }

    /// For a block that declares names of its own. It belongs to whatever is around it.
    pub(crate) fn push_block(&mut self, lines: (u32, u32)) {
        self.push(ScopeKind::Block, "", lines);
        let block = self.declaration_id();
        self.recorded[block as usize].row.owner_symbol_name = self.innermost_name();
    }

    pub(crate) fn pop(&mut self) {
        self.open.pop();
    }

    /// For a function that only its own body can call by name.
    pub(crate) fn pop_and_name(&mut self, name: Option<&'a str>) {
        if let (Some(closed), Some(name)) = (self.open.pop(), name.filter(|name| !name.is_empty()))
        {
            self.recorded[closed.local_id as usize].row.owner_symbol_name = Some(name);
        }
    }

    pub(crate) fn pop_if(&mut self, name: &str) {
        if self.open.last().is_some_and(|scope| scope.name == name) {
            self.open.pop();
        }
    }

    pub(crate) fn enter_module_root(&mut self) -> OuterScopes<'a> {
        let lexical_parent = self.lexical_parent;
        self.lexical_parent = self.lookup_id();
        OuterScopes { open: std::mem::take(&mut self.open), lexical_parent }
    }

    pub(crate) fn leave_module_root(&mut self, outer: OuterScopes<'a>) {
        self.open = outer.open;
        self.lexical_parent = outer.lexical_parent;
    }

    pub(crate) fn innermost_name(&self) -> Option<&'a str> {
        self.open.iter().rev().map(|scope| scope.name).find(|name| !name.is_empty())
    }

    /// `Shop.checkout.$anon_7`
    pub(crate) fn path(&self, arena: &'a Allocator) -> &'a str {
        let known = self.open.iter().rposition(|scope| scope.path.get().is_some());
        let mut path = known.and_then(|at| self.open[at].path.get()).unwrap_or_default();
        for scope in &self.open[known.map_or(0, |at| at + 1)..] {
            let OpenScope { name, local_id, is_member, .. } = scope;
            if self.row(*local_id).kind == ScopeKind::Block {
                continue;
            }
            let dot = if path.is_empty() { "" } else { "." };
            path = match (is_member, *name) {
                (true, name) => arena.alloc_str(&format!("{path}{dot}$member_{local_id}.{name}")),
                (false, "") => arena.alloc_str(&format!("{path}{dot}$anon_{local_id}")),
                (false, name) if path.is_empty() => name,
                (false, name) => arena.alloc_concat_strs_array([path, dot, name]),
            };
            scope.path.set(Some(path));
        }
        path
    }

    /// The function or class around, unless it is the module itself.
    pub(crate) fn caller(&self) -> Option<Caller<'a>> {
        let mut local_id = self.open.last()?.local_id;
        while local_id != 0 {
            let Recorded { row, symbol, field, .. } = &self.recorded[local_id as usize];
            let is_caller = matches!(
                row.kind,
                ScopeKind::Function | ScopeKind::Arrow | ScopeKind::Method | ScopeKind::Class
            );
            let own_name = row.owner_symbol_name.filter(|_| is_caller);
            if let Some(name) = field.or(own_name) {
                return Some(Caller { name, symbol: *symbol });
            }
            local_id = row.parent_local_id.unwrap_or(0);
        }
        None
    }

    pub(crate) fn set_symbol(&mut self, symbol: Option<u32>) {
        if let (Some(scope), Some(_)) = (self.open.last(), symbol) {
            self.recorded[scope.local_id as usize].symbol = symbol;
        }
    }

    pub(crate) fn enter_field(&mut self, name: &'a str, symbol: u32) {
        let class = self.declaration_id();
        self.fields.insert(class, Field { name, symbol, has_function: false });
    }

    pub(crate) fn exit_field(&mut self) -> Option<Field<'a>> {
        self.fields.remove(&self.declaration_id())
    }

    pub(crate) fn row(&self, local_id: u32) -> &ScopeRow<'a> {
        &self.recorded[local_id as usize].row
    }

    pub(crate) fn is_member_function(&self, local_id: u32) -> bool {
        self.recorded[local_id as usize].is_member
    }

    /// The name of the class that holds this scope.
    pub(crate) fn class_around(&self, local_id: u32) -> Option<&'a str> {
        let parent = self.row(self.row(local_id).parent_local_id?);
        parent.owner_symbol_name.filter(|_| parent.kind == ScopeKind::Class)
    }

    /// The scope that a declaration here belongs to.
    pub(crate) fn declaration_id(&self) -> u32 {
        self.open.last().map_or(0, |scope| scope.local_id)
    }

    /// The scope that a `var` here belongs to, outside of blocks and loops.
    pub(crate) fn var_id(&self) -> u32 {
        let is_function = |scope: &&OpenScope| {
            let kind = self.row(scope.local_id).kind;
            !matches!(kind, ScopeKind::Block | ScopeKind::For | ScopeKind::Catch)
        };
        self.open.iter().rev().find(is_function).map_or(0, |scope| scope.local_id)
    }

    /// The scope where looking up a name starts.
    pub(crate) fn lookup_id(&self) -> u32 {
        self.open.last().map_or(self.lexical_parent, |scope| scope.local_id)
    }

    pub(crate) fn into_rows(self, last_line: u32) -> Vec<ScopeRow<'a>> {
        let mut rows: Vec<_> = self.recorded.into_iter().map(|scope| scope.row).collect();
        rows[0].line_end = last_line;
        rows
    }
}
