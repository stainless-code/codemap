//! Functions, types, constants, modules and macros, with the fields and the
//! functions of a type.

use codemap_facts::{Base, Export, Function, INTERNAL, Implementation, Param, Symbol};
use codemap_text::Position;
use ra_ap_syntax::ast::{
    self, AstNode, HasGenericArgs, HasGenericParams, HasModuleItem, HasName, HasTypeBounds,
    HasVisibility,
};
use ra_ap_syntax::{SyntaxKind, SyntaxNode, TextRange};
use serde_json::{Value, json};

use crate::attributes::Attributes;
use crate::copied;
use crate::docs::{doc_of, is_comment};
use crate::macros::Brackets;
use crate::types::as_text;
use crate::walk::{Local, Walk};

/// Who may use an item.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reach {
    Public,
    /// `pub(crate)`, `pub(super)` or `pub(in …)`
    Internal,
    Private,
}

pub(crate) fn reach_of(item: &impl HasVisibility) -> Reach {
    match item.visibility() {
        Some(visibility) if visibility.visibility_inner().is_some() => Reach::Internal,
        Some(_) => Reach::Public,
        None => Reach::Private,
    }
}

/// An item with a name, before it is a symbol.
struct Named<'a> {
    name: &'a str,
    at: TextRange,
    kind: &'static str,
    reach: Reach,
    /// Up to here, it is the signature.
    ends_at: Option<TextRange>,
}

impl<'a> Walk<'a> {
    pub(crate) fn item(&mut self, node: &SyntaxNode) {
        let Some(item) = ast::Item::cast(node.clone()) else { return };
        match item {
            ast::Item::Fn(function) => self.function(&function),
            ast::Item::Struct(one) => self.structure(&one, "struct", one.field_list().as_ref()),
            ast::Item::Union(one) => {
                self.structure(&one, "union", one.record_field_list().map(Into::into).as_ref());
            }
            ast::Item::Enum(one) => self.enumeration(&one),
            ast::Item::Trait(one) => self.trait_item(&one),
            ast::Item::Impl(one) => self.implementation(&one),
            ast::Item::TypeAlias(one) => {
                let symbol = self.declare(&one, "type", None);
                self.block(|walk| {
                    walk.generics(&one, |_, nth| Some(nth));
                    walk.note_type(symbol, one.ty().and_then(|typ| walk.typ(&typ)));
                    walk.maybe(one.type_bound_list().as_ref());
                    walk.maybe(one.ty().as_ref());
                });
            }
            ast::Item::Const(one) => {
                let value = one.body().map(|body| walk_text(self, body.syntax()));
                let symbol = self.constant(&one, "const", value);
                self.note_type(symbol, one.ty().and_then(|typ| self.typ(&typ)));
                self.maybe(one.ty().as_ref());
                self.maybe(one.body().as_ref());
            }
            ast::Item::Static(one) => {
                let symbol = self.constant(&one, "static", None);
                self.note_type(symbol, one.ty().and_then(|typ| self.typ(&typ)));
                self.maybe(one.ty().as_ref());
                self.maybe(one.body().as_ref());
            }
            ast::Item::Module(one) => self.module(&one),
            ast::Item::Use(one) => self.use_item(&one),
            ast::Item::ExternCrate(one) => self.extern_crate(&one),
            ast::Item::MacroRules(one) => {
                self.macro_item(&one, one.syntax());
            }
            ast::Item::MacroDef(one) => {
                self.macro_item(&one, one.syntax());
            }
            ast::Item::MacroCall(call) => self.macro_call(&call),
            ast::Item::ExternBlock(one) => {
                self.attributes(one.syntax(), None);
                self.maybe(one.extern_item_list().as_ref());
            }
            ast::Item::AsmExpr(_) => {}
        }
    }

    /// Adds a symbol for an item, with its attributes.
    fn declare(
        &mut self,
        item: &(impl HasName + HasVisibility),
        kind: &'static str,
        ends_at: Option<TextRange>,
    ) -> Option<usize> {
        let name = item.name()?;
        let (name, at) = self.name_at(name.syntax().text_range());
        let named = Named { name, at, kind, reach: self.reach_of(item), ends_at };
        Some(self.add(item.syntax(), &named, None).0)
    }

    fn reach_of(&self, item: &impl HasVisibility) -> Reach {
        self.innermost().reach.unwrap_or_else(|| reach_of(item))
    }

    fn add(
        &mut self,
        item: &SyntaxNode,
        named: &Named<'a>,
        function: Option<Function<'a>>,
    ) -> (usize, Attributes<'a>) {
        let (at, end) = self.columns(named.at);
        let lines = self.lines_of(item);
        let around = self.innermost();
        let (scope, of_type) = (around.scope, around.of_type);
        let parent = of_type.or_else(|| around.symbol.map(|at| self.facts.symbols[at].name));
        let class_scope = of_type.map(|_| scope);
        let symbol = self.facts.symbols.len();
        self.facts.symbols.push(Symbol {
            name: named.name,
            kind: named.kind,
            line_start: lines.0,
            line_end: lines.1,
            signature: self.signature(item, named.ends_at),
            doc: doc_of(item),
            value: None,
            parent,
            name_at: at,
            name_end: end,
            scope,
            class_scope,
            is_public: named.reach == Reach::Public,
            return_type: None,
            value_type: None,
            function,
        });
        let is_at_top = scope == 0;
        if is_at_top && parent.is_none() && named.reach != Reach::Private {
            self.export(named, at, end);
        }
        (symbol, self.attributes(item, Some(symbol)))
    }

    fn export(&mut self, named: &Named<'a>, at: Position, end: u32) {
        self.facts.exports.push(Export {
            name: named.name,
            kind: match named.kind {
                _ if named.reach == Reach::Internal => INTERNAL,
                "struct" | "enum" | "union" | "trait" | "type" => "type",
                _ => "value",
            },
            at,
            end,
            source: None,
            imported: None,
            is_type_only: false,
        });
    }

    /// `pub fn save(&self) -> bool`, without what stands around and in it.
    fn signature(&self, item: &SyntaxNode, ends_at: Option<TextRange>) -> String {
        let is_part = |kind| !is_comment(kind) && kind != SyntaxKind::ATTR;
        let first = item.children_with_tokens().find(|part| is_part(part.kind()));
        let start = first.map_or_else(|| item.text_range(), |first| first.text_range()).start();
        let end = ends_at.map_or_else(|| item.text_range().end(), TextRange::start).max(start);
        on_one_line(
            self.text(TextRange::new(start, end)).trim_ascii_end().trim_end_matches([';', ',']),
        )
    }

    fn constant(
        &mut self,
        item: &(impl HasName + HasVisibility + ast::HasAttrs),
        kind: &'static str,
        value: Option<&'a str>,
    ) -> Option<usize> {
        let equals = item.syntax().children_with_tokens().find(|one| one.kind() == SyntaxKind::EQ);
        let symbol = self.declare(item, kind, equals.map(|equals| equals.text_range()));
        let is_plain = |value: &&str| {
            value.len() < 100
                && (value.starts_with('"') && value.ends_with('"')
                    || value
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"_-.".contains(&byte)))
        };
        if let (Some(symbol), Some(value)) = (symbol, value.filter(is_plain)) {
            self.facts.symbols[symbol].value = Some(value.to_owned());
        }
        symbol
    }

    /// What a field or a constant holds, what a function gives, and what an alias means.
    fn note_type(&mut self, symbol: Option<usize>, typ: Option<Value>) {
        if let Some((symbol, typ)) = symbol.zip(typ) {
            self.facts.symbols[symbol].value_type = as_text(&typ);
        }
    }

    fn function(&mut self, function: &ast::Fn) {
        let Some(name) = function.name() else { return };
        let (name, at) = self.name_at(name.syntax().text_range());
        let is_method = self.innermost().of_type.is_some();
        let kind = if is_method { "method" } else { "function" };
        let body = function.body();
        let params = function.param_list();
        let count = params.as_ref().map_or(0, |list| list.params().count());
        let facts = Function {
            params: count,
            return_type: function.ret_type().and_then(|one| one.ty()).map(|typ| self.text_of(&typ)),
            is_async: function.async_token().is_some(),
            is_generator: false,
            body_hash: body.as_ref().map(|body| copied::body_hash(body.syntax())),
            ..Function::default()
        };
        let ends_at = body.as_ref().map(|body| body.syntax().text_range());
        let is_at_top = self.around.len() == 1;
        let named = Named { name, at, kind, reach: self.reach_of(function), ends_at };
        let (symbol, attributes) = self.add(function.syntax(), &named, Some(facts));
        if name == "main" && is_at_top && self.macros == 0 {
            let end =
                ends_at.map_or_else(|| function.syntax().text_range().end(), TextRange::start);
            self.mark("main", TextRange::new(at.start(), end), None);
        }
        let lines = self.lines_of(function.syntax());
        self.test(name, &attributes, lines);
        self.block(|walk| {
            // What a function around it has is none of its business, but a method has the
            // `T` of `impl<T>`.
            let outer = std::mem::take(&mut walk.locals);
            let of_type =
                outer.iter().filter(|one| is_method && matches!(one.1, Local::TypeParameter(_)));
            walk.locals.extend(of_type.cloned());
            let own = params.as_ref().and_then(|list| list.self_param()?.ty());
            let is_pinned = own.is_some_and(|own| walk.text_of(&own).contains("Pin<"));
            let is_pinned = std::mem::replace(&mut walk.is_pinned, is_pinned);
            walk.push(kind, Some(name), Some(symbol), lines);
            if is_method {
                walk.locals.push(("self", Local::Variable(Some(Value::from("Self").into()))));
            }
            walk.generics(function, |_, _| None);
            let result = function.ret_type().and_then(|one| one.ty());
            walk.note_type(Some(symbol), result.and_then(|typ| walk.typ(&typ)));
            if let Some(params) = &params {
                walk.params(name, kind, params);
            }
            walk.maybe(function.ret_type().as_ref());
            walk.maybe(body.as_ref());
            let around = walk.around.pop().expect("one for each that was pushed");
            let facts = walk.facts.symbols[symbol].function.as_mut().expect("it was just made");
            facts.complexity = around.complexity.branches + 1;
            facts.cognitive = around.complexity.cognitive;
            facts.nesting = around.complexity.deepest;
            walk.locals = outer;
            walk.is_pinned = is_pinned;
        });
    }

    fn params(&mut self, function: &'a str, kind: &'static str, params: &ast::ParamList) {
        if let Some(typ) = params.self_param().and_then(|own| own.ty()) {
            self.node(typ.syntax());
        }
        for (position, param) in params.params().enumerate() {
            let typ = param.ty();
            if let Some(typ) = &typ {
                self.node(typ.syntax());
            }
            let Some(pattern) = param.pat() else { continue };
            let annotation = typ.as_ref().map(|typ| self.text_of(typ));
            let (at, end) = self.columns(pattern.syntax().text_range());
            self.facts.params.push(Param {
                function,
                function_kind: kind,
                position,
                name: match &pattern {
                    ast::Pat::IdentPat(one) => one
                        .name()
                        .map_or_else(|| self.text_of(&pattern), |name| self.name_of(&name)),
                    pattern => self.text_of(pattern),
                },
                annotation,
                default: None,
                is_rest: false,
                at,
                end,
            });
            let given = typ.as_ref().and_then(|typ| self.typ(typ));
            self.pattern(&pattern, given.as_ref());
        }
    }

    /// `T` and `const N` of `<T: Clone, const N: usize>`, with all bounds. `place_of` says
    /// which type of `Store<A, B>` the nth one is, if the item belongs to a type.
    fn generics(
        &mut self,
        item: &impl HasGenericParams,
        place_of: impl Fn(&str, usize) -> Option<usize>,
    ) {
        let mut types = 0;
        for param in
            item.generic_param_list().iter().flat_map(ast::GenericParamList::generic_params)
        {
            let name = match &param {
                ast::GenericParam::TypeParam(one) => one.name(),
                ast::GenericParam::ConstParam(one) => one.name(),
                ast::GenericParam::LifetimeParam(_) => None,
            };
            if let Some(name) = name {
                let name = self.name_of(&name);
                let own = if let ast::GenericParam::TypeParam(one) = &param {
                    one.type_bound_list()
                } else {
                    None
                };
                let bound = self.bounds_of(name, own, item.where_clause().as_ref());
                let is_type = matches!(param, ast::GenericParam::TypeParam(_));
                let place = is_type.then(|| place_of(name, types)).flatten();
                types += usize::from(is_type);
                let bound = match (place, bound) {
                    (Some(place), Some(bound)) => Some(json!({ "param": place, "bound": bound })),
                    (Some(place), None) => Some(json!({ "param": place })),
                    (None, bound) => bound,
                };
                self.locals.push((name, Local::TypeParameter(bound.map(Into::into))));
            }
        }
        self.maybe(item.generic_param_list().as_ref());
        self.maybe(item.where_clause().as_ref());
    }

    /// What is in the body of a type or a trait belongs to it. What it is made of, and
    /// its type parameters, are known only there.
    fn members(
        &mut self,
        item: &(impl HasName + HasVisibility + HasGenericParams),
        kind: &'static str,
        body: Option<TextRange>,
        read: impl FnOnce(&mut Self, usize),
    ) {
        let Some(symbol) = self.declare(item, kind, body) else { return };
        let name = self.facts.symbols[symbol].name;
        let lines = self.lines_of(item.syntax());
        self.block(|walk| {
            walk.push(if kind == "trait" { "interface" } else { "class" }, Some(name), None, lines);
            walk.here().of_type = Some(name);
            walk.facts.symbols[symbol].class_scope = Some(walk.innermost().scope);
            // A variant and a function of a trait can be used by whoever knows the type.
            walk.here().reach = matches!(kind, "enum" | "trait").then(|| reach_of(item));
            walk.generics(item, |_, nth| Some(nth));
            read(walk, symbol);
            walk.around.pop();
        });
    }

    fn structure(
        &mut self,
        item: &(impl HasName + HasVisibility + HasGenericParams),
        kind: &'static str,
        fields: Option<&ast::FieldList>,
    ) {
        let list = match fields {
            Some(ast::FieldList::RecordFieldList(list)) => Some(list),
            _ => None,
        };
        let body = list.map(|list| list.syntax().text_range());
        self.members(item, kind, body, |walk, symbol| {
            for field in list.iter().flat_map(|list| list.fields()) {
                let own = walk.declare(&field, "property", None);
                walk.note_type(own, field.ty().and_then(|typ| walk.typ(&typ)));
                walk.maybe(field.ty().as_ref());
            }
            if list.is_none() {
                walk.note_type(Some(symbol), walk.types_of_fields(fields));
                walk.maybe(fields);
            }
        });
    }

    fn enumeration(&mut self, one: &ast::Enum) {
        let body = one.variant_list().map(|list| list.syntax().text_range());
        self.members(one, "enum", body, |walk, _| {
            for variant in one.variant_list().iter().flat_map(ast::VariantList::variants) {
                let own = walk.declare(&variant, "variant", None);
                walk.note_type(own, walk.types_of_fields(variant.field_list().as_ref()));
                walk.maybe(variant.field_list().as_ref());
                walk.maybe(variant.const_arg().as_ref());
            }
        });
    }

    fn trait_item(&mut self, one: &ast::Trait) {
        let list = one.assoc_item_list();
        let body = list.as_ref().map(|list| list.syntax().text_range());
        self.members(one, "trait", body, |walk, symbol| {
            for bound in one.type_bound_list().iter().flat_map(ast::TypeBoundList::bounds) {
                if let Some(ast::Type::PathType(typ)) = bound.ty()
                    && let Some(path) = typ.path()
                {
                    walk.base(symbol, &path);
                }
            }
            walk.maybe(one.type_bound_list().as_ref());
            walk.maybe(list.as_ref());
        });
    }

    /// `impl Store { … }` and `impl Display for Store { … }`
    fn implementation(&mut self, one: &ast::Impl) {
        self.attributes(one.syntax(), None);
        let lines = self.lines_of(one.syntax());
        self.block(|walk| {
            let typ = one.self_ty();
            let given = typ.as_ref().map_or_else(Vec::new, |typ| walk.types_in(typ));
            walk.generics(one, |name, _| given.iter().position(|one| *one == name));
            walk.maybe(typ.as_ref());
            walk.maybe(one.trait_().as_ref());
            let name = typ.as_ref().and_then(|typ| walk.name_of_type(typ)).unwrap_or("*");
            walk.push("class", Some(name), None, lines);
            walk.here().of_type = Some(name);
            // `impl crate::Store`: only the whole path says which one it is.
            if let Some(ast::Type::PathType(typ)) = typ.as_ref().map(without_references)
                && let Some((_, Some(path), _)) = typ.path().and_then(|path| walk.base_of(&path))
                && let Some(scope) = walk.facts.scopes.last_mut()
            {
                scope.owner = Some(path);
            }
            if let Some(ast::Type::PathType(of_trait)) = one.trait_()
                && let Some(path) = of_trait.path()
                && one.excl_token().is_none()
            {
                walk.implements(name, &path, lines.0);
            }
            walk.maybe(one.assoc_item_list().as_ref());
            walk.around.pop();
        });
    }

    /// `K` and `V` of `Store<'a, K, V>`
    fn types_in(&self, typ: &ast::Type) -> Vec<&'a str> {
        let ast::Type::PathType(one) = without_references(typ) else { return Vec::new() };
        let list = one.path().and_then(|path| path.segment()?.generic_arg_list());
        let args = list.iter().flat_map(ast::GenericArgList::generic_args);
        args.filter(|arg| matches!(arg, ast::GenericArg::TypeArg(_)))
            .map(|arg| self.text_of(&arg))
            .collect()
    }

    /// `Store` of `&mut crate::Store<'a>`
    pub(crate) fn name_of_type(&self, typ: &ast::Type) -> Option<&'a str> {
        let ast::Type::PathType(one) = without_references(typ) else { return None };
        let name = one.path()?.segment()?.name_ref()?;
        Some(self.name_at(name.syntax().text_range()).0)
    }

    fn base_of(&self, path: &ast::Path) -> Option<(&'a str, Option<&'a str>, Option<&'a str>)> {
        let segment = path.segment()?;
        let name = self.name_at(segment.name_ref()?.syntax().text_range()).0;
        let args = segment.generic_arg_list().map(|list| {
            let text = self.text_of(&list);
            text.trim_start_matches("::").trim_start_matches('<').trim_end_matches('>')
        });
        let qualified = path.qualifier().map(|_| {
            let end = segment
                .name_ref()
                .map_or_else(|| segment.syntax().text_range(), |name| name.syntax().text_range());
            self.text(TextRange::new(path.syntax().text_range().start(), end.end()))
        });
        Some((name, qualified, args))
    }

    fn base(&mut self, class: usize, path: &ast::Path) {
        if let Some((name, qualified, type_args)) = self.base_of(path) {
            self.facts.bases.push(Base { class, relation: "extends", name, qualified, type_args });
        }
    }

    /// The body of the `impl` is the innermost scope.
    fn implements(&mut self, name: &'a str, path: &ast::Path, line: u32) {
        // `impl<T: Read> Source for T` is about any type.
        if self.local(name).is_some() {
            return;
        }
        let Some((base, qualified, type_args)) = self.base_of(path) else { return };
        let [.., outer, body] = &self.around[..] else { return };
        self.facts.implementations.push(Implementation {
            name,
            symbol: None,
            line,
            scope: outer.scope,
            class_scope: body.scope,
            base,
            qualified,
            type_args,
        });
    }

    fn module(&mut self, one: &ast::Module) {
        let Some(name) = one.name() else { return };
        let (name, at) = self.name_at(name.syntax().text_range());
        let Some(list) = one.item_list() else {
            self.module_file(one, name, at);
            return;
        };
        let ends_at = Some(list.syntax().text_range());
        let named = Named { name, at, kind: "module", reach: reach_of(one), ends_at };
        self.add(one.syntax(), &named, None);
        let lines = self.lines_of(one.syntax());
        self.modules.push(name);
        self.push("namespace", Some(name), None, lines);
        for item in list.items() {
            self.item(item.syntax());
        }
        self.around.pop();
        self.modules.pop();
    }

    fn macro_item(&mut self, item: &impl HasName, node: &SyntaxNode) {
        let Some(name) = item.name() else { return };
        let (name, at) = self.name_at(name.syntax().text_range());
        let ends_at = node.children().find(|child| child.kind() == SyntaxKind::TOKEN_TREE);
        let is_exported = self.has_attribute(node, "macro_export");
        let named = Named {
            name,
            at,
            kind: "macro",
            reach: if is_exported { Reach::Public } else { Reach::Private },
            ends_at: ends_at.map(|body| body.text_range()),
        };
        let (symbol, _) = self.add(node, &named, None);
        let lines = self.lines_of(node);
        self.push("function", Some(name), Some(symbol), lines);
        for body in node.children().filter(|child| child.kind() == SyntaxKind::TOKEN_TREE) {
            self.tokens(&body, Brackets::Calls);
        }
        self.around.pop();
    }
}

fn walk_text<'a>(walk: &Walk<'a>, node: &SyntaxNode) -> &'a str {
    walk.text(node.text_range())
}

/// Each run of spaces and line breaks becomes one space.
pub(crate) fn on_one_line(text: &str) -> String {
    if !text.contains(['\n', '\r', '\t']) {
        return text.to_owned();
    }
    text.split_ascii_whitespace().collect::<Vec<_>>().join(" ")
}

/// `Store` of `&mut (Store)`
fn without_references(typ: &ast::Type) -> ast::Type {
    let inner = match typ {
        ast::Type::RefType(one) => one.ty(),
        ast::Type::ParenType(one) => one.ty(),
        _ => None,
    };
    inner.map_or_else(|| typ.clone(), |inner| without_references(&inner))
}
