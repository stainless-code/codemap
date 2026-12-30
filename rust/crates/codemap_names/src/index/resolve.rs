use super::Index;
use super::exports::Modules;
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
    /// The `name` in `export { name }`, which stands for whatever it denotes.
    pub(crate) is_export: bool,
    /// The `A` in the type `A.B`.
    pub(crate) is_qualifier: bool,
    /// The scope declares the name in a way that has no symbol. Nothing
    /// outside of it can be meant.
    pub(crate) hidden_from: Option<u32>,
}

impl Site {
    pub(crate) fn new(file: File, name: Name, scope: Option<u32>, space: Space) -> Self {
        Self { file, name, scope, space, is_export: false, is_qualifier: false, hidden_from: None }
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
        let candidates = self.symbols.named(site.file, site.name);
        if let Some(symbol) = self.declaration_around(candidates, site) {
            return Binding::SameFile(symbol);
        }
        if site.hidden_from.is_some() {
            return Binding::Unresolved;
        }
        if site.is_qualifier
            && let Some(namespace) = self.namespace_around(candidates, site)
        {
            return Binding::SameFile(namespace);
        }
        if let Some(import) = self.imports.named(site.file, site.name) {
            return self
                .imports
                .target_of(site.file, import)
                .and_then(|target| self.exported(target, import.imported, site.space))
                .unwrap_or(Binding::Outside);
        }
        if self.globals.has(site.name, site.space) { Binding::Global } else { Binding::Unresolved }
    }

    /// What a file publishes under a name: `Imported` if it declares it itself,
    /// `ReExported` if another one does, nothing if it has no such export.
    pub(crate) fn exported(&self, file: File, name: Name, space: Space) -> Option<Binding<'_>> {
        if let Some(local) = self.exports.local(file, name) {
            return Some(Binding::Imported(self.top_level(file, local, space)));
        }
        if let Some((file, name)) = self.exports.origin(file, name, Modules::AsNames) {
            return Some(Binding::ReExported(self.top_level(file, name, space)));
        }
        self.exports.re_export(file, name).map(|_| Binding::Imported(None))
    }

    fn top_level(&self, file: File, name: Name, space: Space) -> Option<&Symbol> {
        let candidates = self.symbols.named(file, name);
        let first = candidates.iter().find(|symbol| symbol.scope == 0)?;
        Some(in_space(candidates, first, space))
    }

    fn declaration_around<'a>(&self, candidates: &'a [Symbol], site: Site) -> Option<&'a Symbol> {
        if candidates.is_empty() {
            return None;
        }
        let scopes = self.scopes.of(site.file);
        let mut next = site.scope;
        while let Some(scope) = next
            && site.hidden_from != Some(scope)
        {
            if let Some(symbol) = self.declaration_in(candidates, scope, site) {
                let symbol = in_space(candidates, symbol, site.space);
                return Some(with_body(candidates, symbol));
            }
            next = if scope == 0 { None } else { scopes.parent(scope) };
        }
        None
    }

    fn declaration_in<'a>(
        &self,
        candidates: &'a [Symbol],
        scope: u32,
        site: Site,
    ) -> Option<&'a Symbol> {
        let find = |matches: &dyn Fn(&Symbol) -> bool| {
            let here = |symbol: &&Symbol| symbol.scope == scope && matches(symbol);
            let mut found = candidates.iter().filter(here);
            found.clone().find(|symbol| !symbol.is_global()).or_else(|| found.next())
        };
        let is_type = site.space == Space::Type;
        find(&|symbol| site.space.has(symbol.kind) && !(is_type && symbol.kind == Kind::Namespace))
            .or_else(|| {
                let only_type = |symbol: &Symbol| {
                    Space::Type.has(symbol.kind) && !Space::Value.has(symbol.kind)
                };
                site.is_export.then(|| find(&only_type)).flatten()
            })
            .or_else(|| {
                self.scopes.merged_member(candidates, scope, |symbol| {
                    symbol.kind != Kind::Namespace && site.space.has(symbol.kind)
                })
            })
    }

    fn namespace_around<'a>(&self, candidates: &'a [Symbol], site: Site) -> Option<&'a Symbol> {
        let scopes = self.scopes.of(site.file);
        let mut next = site.scope;
        while let Some(scope) = next {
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
        let group = self.scopes.group_of_declaration(namespace)?;
        self.symbols.named(namespace.file, name).iter().find(|symbol| {
            symbol.is_exported
                && self.scopes.group_of(symbol.file, symbol.scope) == Some(group)
                && matches(symbol)
        })
    }

    /// `declare function f(): f.Result` and `declare namespace f { … }` are one.
    pub(crate) fn namespace_of_signature(&self, symbol: &Symbol) -> Option<&Symbol> {
        if symbol.form != Form::Signature {
            return None;
        }
        self.symbols.named(symbol.file, symbol.name).iter().find(|candidate| {
            candidate.kind == Kind::Namespace && candidate.scope == 0 && !candidate.is_global()
        })
    }
}

fn is_value(symbol: &Symbol) -> bool {
    Space::Value.has(symbol.kind)
}

/// Of a signature and a type with one name at the top of the module, the one
/// that the space asks for.
fn in_space<'a>(candidates: &'a [Symbol], first: &'a Symbol, space: Space) -> &'a Symbol {
    let is_signature = first.form == Form::Signature;
    if first.scope != 0 {
        return first;
    }
    let better = match space {
        Space::Type if is_signature => {
            candidates.iter().find(|symbol| symbol.scope == 0 && symbol.form != Form::Signature)
        }
        Space::Value if matches!(first.kind, Kind::Interface | Kind::Type | Kind::Namespace) => {
            candidates.iter().find(|symbol| symbol.form == Form::Signature)
        }
        _ => None,
    };
    better.unwrap_or(first)
}

/// An overload stands for the function with the body.
fn with_body<'a>(candidates: &'a [Symbol], symbol: &'a Symbol) -> &'a Symbol {
    if symbol.kind != Kind::Function || symbol.has_body {
        return symbol;
    }
    let implementation = candidates.iter().find(|candidate| {
        candidate.scope == symbol.scope && candidate.kind == Kind::Function && candidate.has_body
    });
    implementation.unwrap_or(symbol)
}
