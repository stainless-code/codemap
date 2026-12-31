//! Everything that a file declares.

use indexmap::IndexMap;
use oxc::allocator::{Address, UnstableAddress};
use oxc::ast::ast::{
    AssignmentExpression, AssignmentOperator, Declaration, ExportDefaultDeclarationKind,
    Expression, Function, FunctionType, MemberExpression, ObjectProperty, ObjectPropertyKind,
    Program, PropertyKey, PropertyKind, Statement, TSEnumDeclaration, TSEnumMemberName,
    TSInterfaceDeclaration, TSType, TSTypeAliasDeclaration, VariableDeclaration,
    VariableDeclarationKind,
};
use oxc::span::{GetSpan, Span};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::ast::{FunctionValue, binding_name, declared_name, first_argument, unwrap_types};
use crate::components::Components;
use crate::context::{Context, MemberKind, NamedFunction, columns};
use crate::heritage::Child;
use crate::modules::Modules;
use crate::object_paths::{ObjectPaths, literal_of, object_paths};
use crate::patterns::{Owner, Pattern, plain_symbol};
use crate::rows::{OwnerKind, ScopeKind, SymbolKind, SymbolRow};
use crate::value_types::{aliased_type, constructed_by_interface, function_result, value_type_of};

#[derive(Default)]
pub(crate) struct Symbols<'a> {
    pub modules: Modules<'a>,
    /// The name that a class without one goes by.
    pub class_names: FxHashMap<Address, &'a str>,
    /// Functions of the module that only have signatures.
    signatures: FxHashSet<Address>,
    /// The comment in front of the first signature, for the function itself.
    overload_docs: FxHashMap<(u32, &'a str), Option<&'a str>>,
    object_paths: ObjectPaths<'a>,
}

const RETURN_THE_FUNCTION_THEY_GET: [&str; 8] = [
    "debounce",
    "forwardRef",
    "memo",
    "observer",
    "throttle",
    "useCallback",
    "useEvent",
    "useStableCallback",
];

fn is_wrapper(callee: &Expression<'_>) -> bool {
    let name = match callee {
        Expression::Identifier(identifier) => Some(identifier.name.as_str()),
        Expression::StaticMemberExpression(member) if member.object.is_specific_id("React") => {
            Some(member.property.name.as_str())
        }
        _ => None,
    };
    name.is_some_and(|name| RETURN_THE_FUNCTION_THEY_GET.contains(&name))
}

/// The function in `value`, also in `memo(…)` and the like.
pub(crate) fn held_function<'a>(value: Option<&'a Expression<'a>>) -> Option<FunctionValue<'a>> {
    let value = value?;
    if let Some(function) = FunctionValue::of(value) {
        return Some(function);
    }
    let mut node = unwrap_types(value);
    let mut is_wrapped = false;
    while let Expression::CallExpression(call) = node
        && is_wrapper(&call.callee)
    {
        node = unwrap_types(first_argument(&call.arguments)?);
        is_wrapped = true;
    }
    FunctionValue::of(node).filter(|_| is_wrapped)
}

/// `<Shop />` can only be a component in a file with JSX.
pub(crate) fn is_component_candidate(name: &str, has_jsx: bool) -> bool {
    has_jsx && name.starts_with(|c: char| c.is_ascii_uppercase())
}

const fn variable_kind(kind: VariableDeclarationKind) -> SymbolKind {
    match kind {
        VariableDeclarationKind::Var => SymbolKind::Var,
        VariableDeclarationKind::Let => SymbolKind::Let,
        VariableDeclarationKind::Const => SymbolKind::Const,
        VariableDeclarationKind::Using => SymbolKind::Using,
        VariableDeclarationKind::AwaitUsing => SymbolKind::AwaitUsing,
    }
}

impl<'a> Context<'a> {
    pub(crate) fn line_range(&self, span: Span) -> (u32, u32) {
        (self.lines.line(span.start), self.lines.line(span.end))
    }

    /// Fills in where the name stands.
    pub(crate) fn place_name(&self, row: &mut SymbolRow<'a>, name: Span) {
        let (start, column_end) = columns(&self.lines, name);
        row.name_line = (start.line != row.line_start).then_some(start.line);
        row.name_column_start = start.column;
        row.name_column_end = column_end;
    }

    /// The name in a key, without its quotes.
    pub(crate) fn place_key(&self, row: &mut SymbolRow<'a>, key: &PropertyKey<'a>) {
        let mut span = key.span();
        if matches!(key, PropertyKey::StringLiteral(_)) {
            span = Span::new(span.start + 1, span.end - 1);
        }
        self.place_name(row, span);
    }

    /// Fills in what only a function has.
    pub(crate) fn describe_function(&self, row: &mut SymbolRow<'a>, function: FunctionValue<'a>) {
        row.param_count = Some(function.params().count());
        row.return_type = function.return_type().map(|node| self.type_text(node));
        row.is_async = function.is_async();
        row.is_generator = function.is_generator();
        row.value_type = function_result(self, function);
    }

    pub(crate) fn function_signature(
        &self,
        prefix: &str,
        name: &str,
        function: FunctionValue<'a>,
    ) -> &'a str {
        let mut text = String::from(prefix);
        self.write_function(name, function, &mut text);
        self.keep(&text)
    }
}

impl<'a> Symbols<'a> {
    pub(crate) fn program(&mut self, cx: &Context<'a>, program: &'a Program<'a>) {
        self.collect_signatures(program);
        self.object_paths = object_paths(cx, program);
    }

    /// Of a function without a body here, the first signature becomes a symbol.
    fn collect_signatures(&mut self, program: &'a Program<'a>) {
        let functions = program.body.iter().filter_map(|statement| match statement {
            Statement::FunctionDeclaration(function) => Some(function),
            Statement::ExportDeclaration(export) => match &export.declaration {
                Declaration::FunctionDeclaration(function) => Some(function),
                _ => None,
            },
            Statement::ExportDefaultDeclaration(export) => match &export.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(function) => Some(function),
                _ => None,
            },
            _ => None,
        });
        let (signatures, with_body): (Vec<_>, Vec<_>) =
            functions.partition(|function| function.r#type == FunctionType::TSDeclareFunction);
        let name_of = |function: &Function<'a>| Some(function.id.as_ref()?.name.as_str());
        let mut represented: FxHashSet<_> =
            with_body.iter().filter_map(|function| name_of(function)).collect();
        for signature in signatures {
            if name_of(signature).is_some_and(|name| represented.insert(name)) {
                self.signatures.insert(signature.unstable_address());
            }
        }
    }

    /// Gives back the symbol of a function that has a body.
    pub(crate) fn enter_function(
        &mut self,
        cx: &mut Context<'a>,
        function: &'a Function<'a>,
        components: &mut Components<'a>,
    ) -> Option<u32> {
        let id = function.id.as_ref()?;
        let name = declared_name(Some(id))?;
        let value = FunctionValue::Function(function);
        let (line_start, line_end) = cx.line_range(function.span);
        let has_body = function.body.is_some();
        let is_global = !has_body && self.modules.is_global_augmentation();
        let overload = (cx.scopes.declaration_id(), name);
        let address = function.unstable_address();
        let (is_exported, is_default_export) = self.modules.export_flags(cx, address, name);
        let first_doc = self.overload_docs.get(&overload).copied().flatten();
        let mut row = SymbolRow {
            line_end,
            signature: cx.function_signature(if is_global { "global " } else { "" }, name, value),
            is_exported,
            is_default_export,
            doc_comment: cx
                .doc_before(function.span.start)
                .or_else(|| first_doc.filter(|_| has_body)),
            parent_name: cx.scopes.innermost_name(),
            scope_local_id: Some(cx.scopes.declaration_id()),
            body_line_count: has_body.then(|| line_end - line_start + 1),
            ..plain_symbol(name, SymbolKind::Function, line_start)
        };
        cx.place_name(&mut row, id.span);
        cx.describe_function(&mut row, value);
        let symbol = cx.symbol_index();
        cx.rows.symbols.push(row);

        let notes = cx.note(address);
        notes.has_scope = true;
        if has_body {
            notes.symbol = Some(symbol);
            self.overload_docs.remove(&overload);
        }
        cx.scopes.push(ScopeKind::Function, name, (line_start, line_end));
        cx.scopes.set_symbol(Some(symbol));
        cx.push_type_params(value.type_parameters(), Some(name));
        cx.push_params(value.params(), Owner { name: Some(name), kind: OwnerKind::Function });
        if has_body && is_component_candidate(name, cx.has_jsx) {
            components.enter(name);
        }
        has_body.then_some(symbol)
    }

    /// A signature that belongs to a function, or stands for one.
    pub(crate) fn enter_signature(
        &mut self,
        cx: &mut Context<'a>,
        function: &'a Function<'a>,
        components: &mut Components<'a>,
    ) {
        let doc = cx.doc_before(function.span.start);
        if let Some(id) = &function.id {
            let overload = (cx.scopes.declaration_id(), id.name.as_str());
            self.overload_docs.entry(overload).or_insert(doc);
        }
        if self.signatures.contains(&function.unstable_address()) || self.modules.is_directly_in(cx)
        {
            self.enter_function(cx, function, components);
        }
    }

    pub(crate) fn variables(
        &mut self,
        cx: &mut Context<'a>,
        declaration: &'a VariableDeclaration<'a>,
    ) {
        let kind = variable_kind(declaration.kind);
        let address = declaration.unstable_address();
        let scope_id =
            if kind == SymbolKind::Var { cx.scopes.var_id() } else { cx.scopes.declaration_id() };
        for variable in &declaration.declarations {
            let init = variable.init.as_ref();
            let name = binding_name(&variable.id).filter(|name| !name.is_empty());
            let Some(name) = name else {
                let modules = &self.modules;
                let parent = cx.scopes.innermost_name();
                if variable.id.is_destructuring_pattern() {
                    cx.push_destructured(variable, init, (kind, scope_id), parent, |cx, name| {
                        modules.export_flags(cx, address, name)
                    });
                }
                continue;
            };
            let (line_start, line_end) = cx.line_range(variable.span);
            let function = held_function(init);
            if let Some(init) = init {
                self.note_class_name(init, name);
            }
            let (is_exported, is_default_export) = self.modules.export_flags(cx, address, name);
            let mut row = SymbolRow {
                line_end,
                is_exported,
                is_default_export,
                doc_comment: cx.doc_before(declaration.span.start),
                parent_name: cx.scopes.innermost_name(),
                scope_local_id: Some(scope_id),
                ..plain_symbol(name, kind, line_start)
            };
            let (start, column_end) =
                cx.name_columns(name, variable.id.span(), variable.type_annotation.is_some());
            row.name_line = (start.line != line_start).then_some(start.line);
            row.name_column_start = start.column;
            row.name_column_end = column_end;
            let symbol = cx.symbol_index();
            let Some(function) = function else {
                let signature = cx.arena.alloc_concat_strs_array([kind.as_str(), " ", name]);
                row.signature = self.modules.mark_declared(cx, declaration.declare, signature);
                row.value = cx.literal_value(init);
                if kind == SymbolKind::Const {
                    row.members = init.and_then(|init| texts_in_object(cx, init));
                }
                let names = cx.names_here();
                let value = init.and_then(|init| value_type_of(cx, init, names));
                row.value_type = Pattern::Variable(variable).value_type(cx, names, value);
                cx.rows.symbols.push(row);
                continue;
            };
            row.kind = SymbolKind::Function;
            row.signature = cx.function_signature("", name, function);
            row.body_line_count = Some(line_end - line_start + 1);
            cx.describe_function(&mut row, function);
            cx.rows.symbols.push(row);

            let is_inside_wrapper = init.and_then(FunctionValue::of).is_none();
            let notes = cx.note(function.address());
            notes.symbol = Some(symbol);
            notes.named = Some(NamedFunction {
                name,
                line_start,
                line_end,
                symbol,
                member: None,
                is_inside_wrapper,
            });
        }
    }

    pub(crate) fn note_class_name(&mut self, value: &'a Expression<'a>, name: &'a str) {
        if let Expression::ClassExpression(class) = unwrap_types(value) {
            self.class_names.insert(class.unstable_address(), name);
        }
    }

    pub(crate) fn object_property(&self, cx: &mut Context<'a>, property: &'a ObjectProperty<'a>) {
        let kind = match property.kind {
            PropertyKind::Init => MemberKind::Method,
            PropertyKind::Get => MemberKind::Getter,
            PropertyKind::Set => MemberKind::Setter,
        };
        let (Some(name), Some(function)) =
            (cx.member_name(&property.key, property.computed), FunctionValue::of(&property.value))
        else {
            return;
        };
        let path = self.object_paths.get(&property.unstable_address()).copied();
        let mut row = member_row(cx, name, kind, function, property.span, property.key.span());
        row.object_path = path;
        cx.place_key(&mut row, &property.key);
        add_member(cx, function, kind, row);
    }

    /// `shop.checkout = function () {}`
    pub(crate) fn assignment(cx: &mut Context<'a>, assignment: &'a AssignmentExpression<'a>) {
        if assignment.operator != AssignmentOperator::Assign {
            return;
        }
        let Some(target) = assignment.left.as_member_expression() else { return };
        let (Some(name), Some(function)) =
            (cx.accessed_name(target), FunctionValue::of(&assignment.right))
        else {
            return;
        };
        if name == "exports" && target.object().is_specific_id("module") {
            return;
        }
        let (key, is_quoted) = match target {
            MemberExpression::ComputedMemberExpression(member) => {
                (member.expression.span(), member.expression.is_string_literal())
            }
            MemberExpression::StaticMemberExpression(member) => (member.property.span, false),
            MemberExpression::PrivateFieldExpression(member) => (member.field.span, false),
        };
        let kind = MemberKind::Method;
        let mut row = member_row(cx, name, kind, function, assignment.span, key);
        let quote = u32::from(is_quoted);
        cx.place_name(&mut row, Span::new(key.start + quote, key.end - quote));
        add_member(cx, function, kind, row);
    }

    pub(crate) fn type_alias(&self, cx: &mut Context<'a>, alias: &'a TSTypeAliasDeclaration<'a>) {
        let name = alias.id.name.as_str();
        if name.is_empty() {
            return;
        }
        let mut signature = format!("type {name}");
        cx.write_type_parameters(alias.type_parameters.as_deref(), &mut signature);
        let mut row = self.type_row(
            cx,
            SymbolKind::Type,
            name,
            alias.span,
            alias.unstable_address(),
            alias.id.span,
        );
        row.signature = self.modules.mark_global(cx, cx.keep(&signature));
        row.value_type = aliased_type(cx, alias);
        cx.rows.symbols.push(row);
        let whole = std::slice::from_ref(&alias.type_annotation);
        let parts = match &alias.type_annotation {
            TSType::TSIntersectionType(intersection) => &intersection.types[..],
            // `{ kind: "a" } | { kind: "b" }`
            TSType::TSUnionType(union) => &union.types[..],
            _ => whole,
        };
        for part in parts {
            if let TSType::TSTypeLiteral(literal) = part {
                cx.push_type_members(&literal.members, name);
            }
        }
    }

    /// The row of the interface; its members follow once its scope is open.
    pub(crate) fn interface(
        &self,
        cx: &mut Context<'a>,
        interface: &'a TSInterfaceDeclaration<'a>,
    ) -> Option<u32> {
        let name = interface.id.name.as_str();
        if name.is_empty() {
            return None;
        }
        let mut signature = format!("interface {name}");
        cx.write_type_parameters(interface.type_parameters.as_deref(), &mut signature);
        let bases = interface.extends.iter().map(|base| (&base.type_name, &base.type_arguments));
        cx.write_bases(" extends ", bases, &mut signature);
        let mut row = self.type_row(
            cx,
            SymbolKind::Interface,
            name,
            interface.span,
            interface.unstable_address(),
            interface.id.span,
        );
        row.signature = self.modules.mark_global(cx, cx.keep(&signature));
        row.value_type = constructed_by_interface(cx, interface);
        let symbol = cx.symbol_index();
        cx.rows.symbols.push(row);
        cx.push_type_members(&interface.body.body, name);
        Some(symbol)
    }

    pub(crate) fn interface_body(
        cx: &mut Context<'a>,
        interface: &'a TSInterfaceDeclaration<'a>,
        symbol: u32,
    ) {
        let class_scope_id = cx.scopes.declaration_id();
        let row = cx.symbol_mut(symbol);
        row.class_scope_id = Some(class_scope_id);
        let child = Child {
            name: row.name,
            kind: row.kind,
            line_start: row.line_start,
            scope_local_id: row.scope_local_id.unwrap_or(0),
            class_scope_id,
        };
        cx.record_interface_heritage(child, interface);
        for member in &interface.body.body {
            cx.push_interface_member(member, child);
        }
    }

    pub(crate) fn enumeration(&self, cx: &mut Context<'a>, node: &'a TSEnumDeclaration<'a>) {
        let name = node.id.name.as_str();
        if name.is_empty() {
            return;
        }
        let address = node.unstable_address();
        let mut row = self.type_row(cx, SymbolKind::Enum, name, node.span, address, node.id.span);
        let signature = cx.arena.alloc_concat_strs_array(["enum ", name]);
        row.signature = self.modules.mark_declared(cx, node.declare, signature);
        row.members = enum_members(cx, node);
        cx.rows.symbols.push(row);
    }

    fn type_row(
        &self,
        cx: &Context<'a>,
        kind: SymbolKind,
        name: &'a str,
        span: Span,
        address: Address,
        name_span: Span,
    ) -> SymbolRow<'a> {
        let (line_start, line_end) = cx.line_range(span);
        let is_default_export = self.modules.is_open() && self.modules.is_default(cx, name);
        let mut row = SymbolRow {
            line_end,
            is_exported: self.modules.is_named(cx, address, name) || is_default_export,
            is_default_export,
            doc_comment: cx.doc_before(span.start),
            parent_name: cx.scopes.innermost_name(),
            scope_local_id: Some(cx.scopes.declaration_id()),
            ..plain_symbol(name, kind, line_start)
        };
        cx.place_name(&mut row, name_span);
        row
    }
}

/// JSON: `[{"name":"Red","value":"red"}]`
fn enum_members<'a>(cx: &Context<'a>, node: &'a TSEnumDeclaration<'a>) -> Option<&'a str> {
    if node.body.members.is_empty() {
        return None;
    }
    let mut json = String::from("[");
    for member in &node.body.members {
        let name = match &member.id {
            TSEnumMemberName::Identifier(name) => name.name.as_str(),
            TSEnumMemberName::String(name) | TSEnumMemberName::ComputedString(name) => {
                cx.string(name.value)
            }
            TSEnumMemberName::ComputedTemplateString(_) => "",
        };
        if name.is_empty() {
            continue;
        }
        if json.len() > 1 {
            json.push(',');
        }
        json.push_str("{\"name\":");
        json.push_str(&json_string(name));
        let value = match &member.initializer {
            Some(Expression::StringLiteral(value)) => Some(json_string(cx.string(value.value))),
            Some(Expression::NumericLiteral(value)) if value.value.is_finite() => {
                Some(cx.number(value.value).to_owned())
            }
            Some(Expression::NumericLiteral(_)) => Some("null".to_owned()),
            Some(Expression::BooleanLiteral(value)) => Some(value.value.to_string()),
            _ => None,
        };
        if let Some(value) = value {
            json.push_str(",\"value\":");
            json.push_str(&value);
        }
        json.push('}');
    }
    json.push(']');
    Some(cx.keep(&json))
}

/// `const Keys = { Run: "run" }`, which code uses like an enum. In the same form,
/// and only the texts that nothing behind them in the object replaces.
fn texts_in_object<'a>(cx: &Context<'a>, value: &'a Expression<'a>) -> Option<&'a str> {
    let mut texts: IndexMap<&str, Option<&str>> = IndexMap::new();
    for property in &literal_of(cx, value)?.properties {
        let ObjectPropertyKind::ObjectProperty(property) = property else {
            texts.clear();
            continue;
        };
        let Some(name) = cx.member_name(&property.key, property.computed) else {
            texts.clear();
            continue;
        };
        let text = match unwrap_types(&property.value) {
            Expression::StringLiteral(text) => Some(cx.string(text.value)),
            _ => None,
        };
        texts.insert(name, text);
    }
    let texts: Vec<_> = texts
        .into_iter()
        .filter_map(|(name, text)| {
            let (name, text) = (json_string(name), json_string(text?));
            Some(format!("{{\"name\":{name},\"value\":{text}}}"))
        })
        .collect();
    (!texts.is_empty()).then(|| cx.keep(&format!("[{}]", texts.join(","))))
}

pub(crate) fn json_string(text: &str) -> String {
    serde_json::Value::from(text).to_string()
}

const fn member_symbol_kind(kind: MemberKind) -> SymbolKind {
    match kind {
        MemberKind::Method => SymbolKind::Method,
        MemberKind::Getter => SymbolKind::Getter,
        MemberKind::Setter => SymbolKind::Setter,
    }
}

/// The row of a function in an object. Its lines start at the key.
fn member_row<'a>(
    cx: &Context<'a>,
    name: &'a str,
    kind: MemberKind,
    function: FunctionValue<'a>,
    whole: Span,
    key: Span,
) -> SymbolRow<'a> {
    let line_start = cx.lines.line(key.start);
    let line_end = cx.lines.line(whole.end);
    let prefix = if function.is_async() { "async " } else { "" };
    let mut row = SymbolRow {
        line_end,
        signature: cx.function_signature(prefix, name, function),
        doc_comment: cx.doc_before(whole.start),
        parent_name: cx.scopes.innermost_name(),
        body_line_count: Some(line_end - line_start + 1),
        ..plain_symbol(name, member_symbol_kind(kind), line_start)
    };
    cx.describe_function(&mut row, function);
    row
}

pub(crate) fn add_member<'a>(
    cx: &mut Context<'a>,
    function: FunctionValue<'a>,
    member: MemberKind,
    row: SymbolRow<'a>,
) {
    let symbol = cx.symbol_index();
    let named = NamedFunction {
        name: row.name,
        line_start: row.line_start,
        line_end: row.line_end,
        symbol,
        member: Some(member),
        is_inside_wrapper: false,
    };
    cx.rows.symbols.push(row);
    let notes = cx.note(function.address());
    notes.symbol = Some(symbol);
    notes.has_scope = true;
    notes.named = Some(named);
}
