//! `namespace`, `module` and `declare global`, and what they export.

use oxc::allocator::{Address, UnstableAddress};
use oxc::ast::ast::{
    BindingIdentifier, ExportDefaultDeclarationKind, Expression, ModuleExportName, Statement,
    StringLiteral, TSExternalModuleDeclaration, TSGlobalDeclaration, TSModuleBlock,
    TSNamespaceDeclaration, TSNamespaceDeclarationBody,
};
use oxc::span::Span;
use rustc_hash::FxHashSet;

use crate::augmentations::Augmentation;
use crate::context::Context;
use crate::patterns::plain_symbol;
use crate::rows::{ScopeKind, SymbolKind, SymbolRow};
use crate::scopes::OuterScopes;

/// The modules around the place where the walk is.
#[derive(Default)]
pub(crate) struct Modules<'a> {
    open: Vec<Module<'a>>,
    /// Declarations with `export` in front, inside of a module.
    directly_exported: FxHashSet<Address>,
    pub augmentations: Vec<Augmentation<'a>>,
}

struct Module<'a> {
    names: usize,
    outer_scopes: Option<OuterScopes<'a>>,
    scope_id: u32,
    is_ambient: bool,
    exports: ModuleExports<'a>,
}

#[derive(Default)]
struct ModuleExports<'a> {
    /// Everything in `declare namespace` is exported, unless something says so.
    is_implicit: bool,
    named: FxHashSet<&'a str>,
    default: FxHashSet<&'a str>,
}

/// One part of `namespace Shop.Cart`, or the text of `module "shop"`.
struct ModuleName<'a> {
    name: &'a str,
    shown: &'a str,
    span: Span,
    is_identifier: bool,
}

struct Declared<'a> {
    names: Vec<ModuleName<'a>>,
    span: Span,
    address: Address,
    has_declare: bool,
    keyword: &'static str,
}

impl<'a> Modules<'a> {
    pub(crate) const fn is_open(&self) -> bool {
        !self.open.is_empty()
    }

    pub(crate) fn is_global_augmentation(&self) -> bool {
        self.open.last().is_some_and(|module| module.outer_scopes.is_some())
    }

    /// The signature of a variable, a class or an enum, which says if something
    /// else defines it.
    pub(crate) fn mark_declared(
        &self,
        cx: &Context<'a>,
        has_declare: bool,
        signature: &'a str,
    ) -> &'a str {
        if has_declare {
            cx.arena.alloc_concat_strs_array(["declare ", signature])
        } else {
            self.mark_global(cx, signature)
        }
    }

    /// The signature of the declaration at hand, which says if everybody can see it.
    pub(crate) fn mark_global(&self, cx: &Context<'a>, signature: &'a str) -> &'a str {
        if self.is_global_augmentation() && self.is_directly_in(cx) {
            cx.arena.alloc_concat_strs_array(["global ", signature])
        } else {
            signature
        }
    }

    /// The declaration at hand stands in a module, not in a function there.
    pub(crate) fn is_directly_in(&self, cx: &Context<'a>) -> bool {
        self.open.last().is_some_and(|module| module.scope_id == cx.scopes.declaration_id())
    }

    pub(crate) fn note_export(&mut self, declaration: Address) {
        if self.is_open() && !self.is_global_augmentation() {
            self.directly_exported.insert(declaration);
        }
    }

    pub(crate) fn is_named(&self, cx: &Context<'a>, declaration: Address, name: &str) -> bool {
        let Some(module) = self.open.last() else { return cx.exported.contains(name) };
        let is_exported = module.exports.is_implicit || module.exports.named.contains(name);
        self.directly_exported.contains(&declaration) || (is_exported && self.is_directly_in(cx))
    }

    pub(crate) fn is_default(&self, cx: &Context<'a>, name: &str) -> bool {
        let Some(module) = self.open.last() else { return cx.default_exported.contains(name) };
        module.exports.default.contains(name) && self.is_directly_in(cx)
    }

    /// Whether it is exported, and whether that is the default export.
    pub(crate) fn export_flags(
        &self,
        cx: &Context<'a>,
        declaration: Address,
        name: &str,
    ) -> (bool, bool) {
        let is_default = self.is_default(cx, name);
        (is_default || self.is_named(cx, declaration, name), is_default)
    }

    pub(crate) fn enter_external(
        &mut self,
        cx: &mut Context<'a>,
        module: &'a TSExternalModuleDeclaration<'a>,
    ) {
        let declared = Declared {
            names: vec![quoted_name(cx, &module.id)],
            span: module.span,
            address: module.unstable_address(),
            has_declare: module.declare,
            keyword: "module",
        };
        let name = declared.names[0].name;
        let body = module.body.as_ref().map_or(&[][..], |body| &body.body);
        self.enter(cx, &declared, body);
        if cx.is_module && !name.contains('*') {
            let scope = cx.scopes.declaration_id();
            self.augmentations.push(Augmentation { scope, module: name });
        }
    }

    /// `namespace Shop.Cart {}` is one declaration with two names and one body.
    pub(crate) fn enter_namespace(
        &mut self,
        cx: &mut Context<'a>,
        namespace: &'a TSNamespaceDeclaration<'a>,
    ) -> &'a TSModuleBlock<'a> {
        let mut names = vec![plain_name(&namespace.id)];
        let mut inner = &namespace.body;
        let block = loop {
            match inner {
                TSNamespaceDeclarationBody::TSNamespaceDeclaration(next) => {
                    names.push(plain_name(&next.id));
                    inner = &next.body;
                }
                TSNamespaceDeclarationBody::TSModuleBlock(block) => break block,
            }
        };
        let declared = Declared {
            names,
            span: namespace.span,
            address: namespace.unstable_address(),
            has_declare: namespace.declare,
            keyword: namespace.kind.as_str(),
        };
        self.enter(cx, &declared, &block.body);
        block
    }

    pub(crate) fn enter_global(
        &mut self,
        cx: &mut Context<'a>,
        global: &'a TSGlobalDeclaration<'a>,
    ) {
        let outer_scopes = cx.scopes.enter_module_root();
        let is_ambient = global.declare || self.is_ambient(cx);
        self.open.push(Module {
            names: 0,
            outer_scopes: Some(outer_scopes),
            scope_id: cx.scopes.declaration_id(),
            is_ambient,
            exports: exports_of(cx, &global.body.body, false),
        });
    }

    fn enter(&mut self, cx: &mut Context<'a>, declared: &Declared<'a>, body: &'a [Statement<'a>]) {
        for (at, name) in declared.names.iter().enumerate() {
            let row = self.module_row(cx, declared, name, at == 0);
            let lines = (row.line_start, row.line_end);
            cx.rows.symbols.push(row);
            cx.scopes.push(ScopeKind::Namespace, name.name, lines);
        }
        let is_ambient = declared.has_declare || self.is_ambient(cx);
        self.open.push(Module {
            names: declared.names.len(),
            outer_scopes: None,
            scope_id: cx.scopes.declaration_id(),
            is_ambient,
            exports: exports_of(cx, body, is_ambient),
        });
    }

    fn module_row(
        &self,
        cx: &Context<'a>,
        declared: &Declared<'a>,
        name: &ModuleName<'a>,
        is_first: bool,
    ) -> SymbolRow<'a> {
        let line_start = cx.lines.line(name.span.start);
        let is_default_export = is_first && name.is_identifier && self.is_default(cx, name.name);
        let is_exported =
            !is_first || is_default_export || self.is_named(cx, declared.address, name.name);
        let signature = cx.arena.alloc_concat_strs_array([
            if is_first && declared.has_declare { "declare " } else { "" },
            if is_first && self.is_global_augmentation() { "global " } else { "" },
            declared.keyword,
            " ",
            name.shown,
        ]);
        let doc_comment = if is_first { cx.doc_before(declared.span.start) } else { None };
        let mut row = SymbolRow {
            line_end: cx.lines.line(declared.span.end),
            signature,
            is_exported,
            is_default_export,
            doc_comment,
            parent_name: cx.scopes.innermost_name(),
            scope_local_id: Some(cx.scopes.declaration_id()),
            ..plain_symbol(name.name, SymbolKind::Namespace, line_start)
        };
        cx.place_name(&mut row, name.span);
        row
    }

    pub(crate) fn exit(&mut self, cx: &mut Context<'a>) {
        let Some(module) = self.open.pop() else { return };
        for _ in 0..module.names {
            cx.scopes.pop();
        }
        if let Some(outer) = module.outer_scopes {
            cx.scopes.leave_module_root(outer);
        }
    }

    fn is_ambient(&self, cx: &Context<'a>) -> bool {
        is_declaration_file(cx.path) || self.open.last().is_some_and(|module| module.is_ambient)
    }
}

fn is_declaration_file(path: &str) -> bool {
    [".d.ts", ".d.cts", ".d.mts"].into_iter().any(|ending| path.ends_with(ending))
}

fn plain_name<'a>(id: &BindingIdentifier<'a>) -> ModuleName<'a> {
    let name = id.name.as_str();
    ModuleName { name, shown: name, span: id.span, is_identifier: true }
}

fn quoted_name<'a>(cx: &Context<'a>, id: &'a StringLiteral<'a>) -> ModuleName<'a> {
    let shown = id.raw.map_or("null", |raw| raw.as_str());
    ModuleName { name: cx.string(id.value), shown, span: id.span, is_identifier: false }
}

fn exports_of<'a>(
    cx: &Context<'a>,
    body: &'a [Statement<'a>],
    is_implicit: bool,
) -> ModuleExports<'a> {
    let mut exports = ModuleExports { is_implicit, ..ModuleExports::default() };
    for statement in body {
        match statement {
            Statement::ExportNamedDeclaration(export) => {
                exports.is_implicit = false;
                for specifier in &export.specifiers {
                    let Some(local) = export_name(&specifier.local) else { continue };
                    let exported = match &specifier.exported {
                        ModuleExportName::StringLiteral(name) => cx.string(name.value),
                        name => export_name(name).unwrap_or_default(),
                    };
                    let names = if exported == "default" {
                        &mut exports.default
                    } else {
                        &mut exports.named
                    };
                    names.insert(local);
                }
            }
            Statement::ExportDefaultDeclaration(export) => {
                exports.is_implicit = false;
                let id = match &export.declaration {
                    ExportDefaultDeclarationKind::FunctionDeclaration(function) => {
                        function.id.as_ref()
                    }
                    ExportDefaultDeclarationKind::ClassDeclaration(class) => class.id.as_ref(),
                    ExportDefaultDeclarationKind::TSInterfaceDeclaration(interface) => {
                        Some(&interface.id)
                    }
                    ExportDefaultDeclarationKind::Identifier(identifier) => {
                        exports.default.insert(identifier.name.as_str());
                        None
                    }
                    _ => None,
                };
                exports.default.extend(id.map(|id| id.name.as_str()));
            }
            Statement::TSExportAssignment(export) => {
                exports.is_implicit = false;
                if let Expression::Identifier(identifier) = &export.expression {
                    exports.default.insert(identifier.name.as_str());
                }
            }
            Statement::ExportFromDeclaration(_) | Statement::ExportAllDeclaration(_) => {
                exports.is_implicit = false;
            }
            _ => {}
        }
    }
    exports
}

fn export_name<'a>(name: &ModuleExportName<'a>) -> Option<&'a str> {
    match name {
        ModuleExportName::IdentifierName(name) => Some(name.name.as_str()),
        ModuleExportName::IdentifierReference(name) => Some(name.name.as_str()),
        ModuleExportName::StringLiteral(_) => None,
    }
}
