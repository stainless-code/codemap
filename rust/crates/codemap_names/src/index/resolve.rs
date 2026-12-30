use super::Index;
use super::exports::Modules;
use super::imports::Import;
use super::symbols::{Form, Kind, Symbol};
use crate::texts::{File, Name};

/// TypeScript looks names up in two spaces: `class` is in both.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Space {
    Value,
    Type,
}

impl Space {
    fn has(self, kind: Kind) -> bool {
        match kind {
            Kind::Type | Kind::Interface | Kind::TypeParam => self == Self::Type,
            Kind::Member => false,
            Kind::Class | Kind::Enum | Kind::Namespace => true,
            _ => self == Self::Value,
        }
    }
}

/// A name where it is used.
#[derive(Clone, Copy)]
pub(crate) struct Site {
    pub(crate) file: File,
    pub(crate) name: Name,
    /// The innermost scope around it. Without one, no declaration of the file is found.
    pub(crate) scope: Option<u32>,
    pub(crate) space: Space,
    pub(crate) link: Option<Link>,
    /// The `A` in the type `A.B`.
    pub(crate) is_qualifier: bool,
    /// The scope declares the name in a way that has no symbol. Nothing
    /// outside of it can be meant.
    pub(crate) hidden_from: Option<u32>,
}

/// A name in an import or an export, which can stand for a value and a type.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Link {
    /// `export { name }`
    Export,
    /// `export type { name }`
    TypeExport,
    /// `import type { name }`. It names what it brings, never a declaration of
    /// its own file.
    TypeImport,
}

/// What a use asks a name for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Need {
    Value,
    Type,
    /// The `A` in the type `A.B`.
    Qualifier,
}

impl Need {
    /// How well a declaration fits, the best first. No name leads to a member.
    fn rank(self, kind: Kind) -> u8 {
        let is_namespace = kind == Kind::Namespace;
        match self {
            _ if kind == Kind::Member => 3,
            Self::Value | Self::Type if is_namespace => 1,
            Self::Value if Space::Value.has(kind) => 0,
            Self::Value => 2,
            Self::Type | Self::Qualifier => u8::from(!Space::Type.has(kind)),
        }
    }
}

impl Site {
    /// Where to look, the first one first.
    fn spaces(&self) -> &'static [Space] {
        match (self.link, self.space) {
            (Some(Link::Export), _) => &[Space::Value, Space::Type],
            (Some(Link::TypeExport), _) => &[Space::Type, Space::Value],
            (Some(Link::TypeImport), _) | (None, Space::Type) => &[Space::Type],
            (None, Space::Value) => &[Space::Value],
        }
    }

    fn need(&self, space: Space) -> Need {
        match space {
            Space::Value => Need::Value,
            Space::Type if self.is_qualifier => Need::Qualifier,
            Space::Type => Need::Type,
        }
    }

    pub(crate) fn new(file: File, name: Name, scope: Option<u32>, space: Space) -> Self {
        Self { file, name, scope, space, link: None, is_qualifier: false, hidden_from: None }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Binding<'a> {
    SameFile(&'a Symbol),
    /// Imported from a file of the project, which may not declare it.
    Imported(Option<&'a Symbol>),
    ReExported(Option<&'a Symbol>),
    /// Imported, but not from the project.
    Outside,
    Global,
    Unresolved,
}

impl<'a> Binding<'a> {
    pub(crate) fn symbol(self) -> Option<&'a Symbol> {
        match self {
            Self::SameFile(symbol) => Some(symbol),
            Self::Imported(symbol) | Self::ReExported(symbol) => symbol,
            Self::Outside | Self::Global | Self::Unresolved => None,
        }
    }

    /// `resolution_kind` in the index.
    pub(crate) fn kind(self) -> &'static str {
        match self {
            Self::SameFile(_) => "same-file",
            Self::Imported(_) | Self::Outside => "imported",
            Self::ReExported(_) => "re-exported",
            Self::Global => "global",
            Self::Unresolved => "unresolved",
        }
    }

    pub(crate) fn is_external(self) -> bool {
        matches!(self, Self::Outside | Self::Global)
    }
}

impl Index {
    pub(crate) fn resolve(&self, site: Site) -> Binding<'_> {
        let binding = self.look_up(site);
        let is_found = !matches!(binding, Binding::Unresolved | Binding::Global);
        if is_found || site.link.is_some() || site.space == Space::Type {
            return binding;
        }
        // `export type { Docs }` in a namespace has no row in `exports`.
        let is_in_namespace =
            site.scope.is_some_and(|scope| self.scopes.group_of(site.file, scope).is_some());
        let exported = is_in_namespace
            .then(|| self.declaration_around(Site { link: Some(Link::Export), ..site }))
            .flatten();
        exported.map_or(binding, Binding::SameFile)
    }

    fn look_up(&self, site: Site) -> Binding<'_> {
        let is_own = site.link != Some(Link::TypeImport);
        if is_own && let Some(symbol) = self.declaration_around(site) {
            return Binding::SameFile(symbol);
        }
        if site.hidden_from.is_some() {
            return Binding::Unresolved;
        }
        if is_own
            && site.is_qualifier
            && let Some(namespace) = self.namespace_around(site)
        {
            return Binding::SameFile(namespace);
        }
        if let Some(import) = self.imports.named(site.file, site.name) {
            let need = site.need(site.spaces()[0]);
            let published = self
                .imports
                .target_of(site.file, import)
                .and_then(|target| self.exported(target, import.imported, need));
            if published.and_then(Binding::symbol).is_none()
                && let Some(symbol) = self.declared_for(site.file, import, need)
            {
                return Binding::Imported(Some(symbol));
            }
            return published.unwrap_or(Binding::Outside);
        }
        if self.is_import_equals(site.file, site.name) {
            return Binding::Outside;
        }
        if is_own
            && let Some(module) = self.extended_around(site.file, site.scope)
            && let Some(published) = self.exported(module, site.name, site.need(site.spaces()[0]))
        {
            return published;
        }
        if self.globals.has(site.name, site.space) { Binding::Global } else { Binding::Unresolved }
    }

    /// `import name = require("…")` has neither a specifier nor a symbol.
    fn is_import_equals(&self, file: File, name: Name) -> bool {
        let symbols = self.symbols.named(file, name);
        let mut required = self.imports.required(file, name).iter();
        required.any(|module| !symbols.iter().any(|symbol| module.is_held_by(symbol)))
    }

    /// What a file publishes under a name: `Imported` if it declares it itself,
    /// `ReExported` if another one does, nothing if it has no such export.
    pub(crate) fn exported(&self, file: File, name: Name, need: Need) -> Option<Binding<'_>> {
        if let Some(local) = self.exports.local(file, name) {
            return Some(Binding::Imported(self.top_level(file, local, need)));
        }
        if let Some((file, name)) = self.exports.origin(file, name, Modules::AsNames) {
            return Some(Binding::ReExported(self.top_level(file, name, need)));
        }
        if let Some(symbol) = self.behind_export_equals(file, name, need) {
            return Some(Binding::Imported(Some(symbol)));
        }
        self.exports.re_export(file, name).map(|_| Binding::Imported(None))
    }

    /// With `export = name`, the members of the namespace `name` are exports.
    pub(crate) fn behind_export_equals(
        &self,
        file: File,
        name: Name,
        need: Need,
    ) -> Option<&Symbol> {
        let local = self.exports.local(file, Name::DEFAULT)?;
        let mut declared = self.symbols.named_in(file, local, 0).iter();
        let namespace = declared.find(|symbol| {
            symbol.kind == Kind::Namespace && symbol.scope == 0 && !symbol.is_global()
        })?;
        let members = self.exported_members(namespace, name);
        members.min_by_key(|symbol| need.rank(symbol.kind)).or_else(|| {
            let is_passed_on = self.exports.is_in_namespace(file, name);
            is_passed_on.then(|| self.top_level(file, name, need)).flatten()
        })
    }

    fn exported_members(&self, namespace: &Symbol, name: Name) -> impl Iterator<Item = &Symbol> {
        let file = namespace.file;
        let group = self.scopes.group_of_declaration(namespace);
        let named = self.symbols.named(file, name).iter();
        named.filter(move |symbol| {
            symbol.is_exported
                && group.is_some()
                && self.scopes.group_of(file, symbol.scope) == group
        })
    }

    /// What `declare module "x" { … }` declares for a file that imports it. Of
    /// several, the one that fits best, then the one in the first file.
    pub(crate) fn declared_for(&self, file: File, import: Import, need: Need) -> Option<&Symbol> {
        let files = self.quoted.declared_for(file, import.source).iter();
        let found = files.flat_map(|&file| self.quoted_members(file, import));
        found
            .filter(|symbol| !self.quoted.is_shared(symbol))
            .min_by_key(|symbol| need.rank(symbol.kind))
    }

    fn quoted_members(&self, file: File, import: Import) -> Vec<&Symbol> {
        let mut blocks = self.symbols.declared(file, import.source).iter();
        // All blocks of a file for one module are in one group.
        let Some(block) = blocks.find(|symbol| symbol.form == Form::QuotedModule) else {
            return Vec::new();
        };
        let group = self.scopes.group_of_declaration(block);
        let is_in_block = |scope| group.is_some() && self.scopes.group_of(file, scope) == group;
        let defaults = self.symbols.defaults(file).iter();
        let defaults: Vec<&Symbol> = defaults
            .filter(|one| is_in_block(one.scope))
            .flat_map(|one| {
                let named = self.symbols.named(file, one.name).iter();
                named.filter(|symbol| symbol.id == one.id)
            })
            .collect();
        if import.imported == Name::DEFAULT {
            return defaults;
        }
        let members: Vec<&Symbol> = self.exported_members(block, import.imported).collect();
        if !members.is_empty() {
            return members;
        }
        let namespace = defaults.into_iter().find(|symbol| symbol.kind == Kind::Namespace);
        let members = namespace.map(|it| self.exported_members(it, import.imported));
        members.into_iter().flatten().collect()
    }

    /// The module that `declare module "./x" { … }` around a scope adds to.
    pub(crate) fn extended_around(&self, file: File, scope: Option<u32>) -> Option<File> {
        let scopes = self.scopes.of(file);
        std::iter::successors(scope, |&scope| scopes.parent(scope))
            .find_map(|scope| self.quoted.extended(file, scope))
    }

    fn top_level(&self, file: File, name: Name, need: Need) -> Option<&Symbol> {
        let candidates = self.symbols.named_in(file, name, 0);
        let first = candidates.iter().find(|symbol| symbol.scope == 0)?;
        Some(best_for(need, candidates, first))
    }

    fn declaration_around(&self, site: Site) -> Option<&Symbol> {
        if self.symbols.named(site.file, site.name).is_empty() {
            return None;
        }
        let scopes = self.scopes.of(site.file);
        let mut next = site.scope;
        while let Some(scope) = next
            && site.hidden_from != Some(scope)
        {
            if let Some(symbol) = self.declaration_in(scope, site) {
                return Some(self.with_body(symbol));
            }
            next = if scope == 0 { None } else { scopes.parent(scope) };
        }
        None
    }

    fn declaration_in(&self, scope: u32, site: Site) -> Option<&Symbol> {
        let candidates = self.symbols.named_in(site.file, site.name, scope);
        let find = |matches: &dyn Fn(&Symbol) -> bool| {
            candidates.iter().find(|symbol| symbol.scope == scope && matches(symbol))
        };
        let first = site.spaces().iter().find_map(|&space| {
            let is_type = space == Space::Type;
            let first = find(&|symbol| {
                space.has(symbol.kind) && !(is_type && symbol.kind == Kind::Namespace)
            })?;
            Some(best_for(site.need(space), candidates, first))
        });
        first.or_else(|| {
            self.scopes.group_of(site.file, scope)?;
            let candidates = self.symbols.named(site.file, site.name);
            self.scopes.merged_member(candidates, scope, |symbol| {
                symbol.kind != Kind::Namespace && site.space.has(symbol.kind)
            })
        })
    }

    fn namespace_around(&self, site: Site) -> Option<&Symbol> {
        let scopes = self.scopes.of(site.file);
        let mut next = site.scope;
        while let Some(scope) = next {
            let candidates = self.symbols.named_in(site.file, site.name, scope);
            let namespace = candidates.iter().find(|symbol| {
                symbol.kind == Kind::Namespace && symbol.scope == scope && !symbol.is_global()
            });
            if namespace.is_some() || scope == 0 {
                return namespace;
            }
            next = scopes.parent(scope);
        }
        None
    }

    /// The value `name` of a namespace, from any of its merged declarations.
    pub(crate) fn namespace_value(&self, namespace: &Symbol, name: Name) -> Option<&Symbol> {
        let member = self.namespace_member(namespace, name, is_value)?;
        if member.kind != Kind::Function || member.has_body {
            return Some(member);
        }
        let implementation = self.namespace_member(namespace, name, |symbol| {
            symbol.kind == Kind::Function && symbol.has_body && symbol.scope == member.scope
        });
        implementation.or(Some(member))
    }

    fn namespace_member(
        &self,
        namespace: &Symbol,
        name: Name,
        matches: impl Fn(&Symbol) -> bool,
    ) -> Option<&Symbol> {
        self.exported_members(namespace, name).find(|symbol| matches(symbol))
    }

    /// The namespace that shares its name with a function or a class.
    pub(crate) fn namespace_beside(&self, symbol: &Symbol) -> Option<&Symbol> {
        let candidates = self.symbols.named_in(symbol.file, symbol.name, symbol.scope);
        candidates.iter().find(|other| {
            other.kind == Kind::Namespace && other.scope == symbol.scope && !other.is_global()
        })
    }

    /// An overload stands for the function with the body.
    fn with_body<'a>(&'a self, symbol: &'a Symbol) -> &'a Symbol {
        if symbol.kind != Kind::Function || symbol.has_body {
            return symbol;
        }
        let candidates = self.symbols.named_in(symbol.file, symbol.name, symbol.scope);
        let implementation = candidates.iter().find(|candidate| {
            candidate.scope == symbol.scope
                && candidate.kind == Kind::Function
                && candidate.has_body
        });
        implementation.unwrap_or(symbol)
    }
}

fn is_value(symbol: &Symbol) -> bool {
    Space::Value.has(symbol.kind)
}

/// Of the declarations with one name at the top of the module, the first that
/// fits best. A class and an enum are everything that a name can stand for.
fn best_for<'a>(need: Need, candidates: &'a [Symbol], first: &'a Symbol) -> &'a Symbol {
    if first.scope != 0 || matches!(first.kind, Kind::Class | Kind::Enum) {
        return first;
    }
    let mut best = first;
    let is_like_first =
        |other: &&Symbol| other.scope == 0 && other.is_global() == first.is_global();
    for other in candidates.iter().filter(is_like_first) {
        if need.rank(other.kind) < need.rank(best.kind) {
            best = other;
        }
    }
    best
}
