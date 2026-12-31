//! What classes, interfaces and object types hold.

use oxc::allocator::{Box, UnstableAddress};
use oxc::ast::ast::{
    Class, ClassElement, FunctionType, MethodDefinition, MethodDefinitionKind,
    MethodDefinitionType, PropertyDefinition, PropertyDefinitionType, TSAccessibility,
    TSMethodSignatureKind, TSSignature, TSType, TSTypeName, TSTypeParameterInstantiation,
};
use oxc::span::Span;
use rustc_hash::FxHashMap;

use crate::ast::{FunctionValue, Params, annotation, identifier, type_identifier};
use crate::context::{Context, MemberKind, NamedFunction};
use crate::heritage::Child;
use crate::patterns::plain_symbol;
use crate::rows::{ScopeKind, SymbolKind, SymbolRow, TypeMemberRow};
use crate::symbols::{Symbols, add_member, held_function};
use crate::type_text::write_parameters;
use crate::value_types::{MEMBER_NAMES, annotated_result, annotated_type, value_type_of};

/// A method by `static`, kind and name: signatures belong to the one with a body.
type Overload<'a> = (bool, u8, &'a str);

/// The class that the members belong to.
#[derive(Clone, Copy)]
struct ClassOfMembers<'a> {
    name: Option<&'a str>,
    scope_id: u32,
}

impl<'a> Symbols<'a> {
    pub(crate) fn enter_class(&self, cx: &mut Context<'a>, class: &'a Class<'a>) {
        let Some(id) = class.id.as_ref().filter(|id| !id.name.is_empty()) else { return };
        let name = id.name.as_str();
        let (line_start, line_end) = cx.line_range(class.span);
        let (is_exported, is_default_export) =
            self.modules.export_flags(cx, class.unstable_address(), name);
        let signature = class_signature(cx, class, name);
        let first_decorator = class.decorators.first();
        let mut row = SymbolRow {
            line_end,
            signature: self.modules.mark_declared(cx, class.declare, signature),
            is_exported,
            is_default_export,
            doc_comment: cx.doc_before(class.span.start).or_else(|| {
                first_decorator.and_then(|decorator| cx.doc_before(decorator.span.start))
            }),
            parent_name: cx.scopes.innermost_name(),
            scope_local_id: Some(cx.scopes.declaration_id()),
            ..plain_symbol(name, SymbolKind::Class, line_start)
        };
        cx.place_name(&mut row, id.span);
        let symbol = cx.symbol_index();
        let scope_local_id = cx.scopes.declaration_id();
        cx.scopes.push(ScopeKind::Class, name, (line_start, line_end));
        cx.scopes.set_symbol(Some(symbol));
        let scope_id = cx.scopes.declaration_id();
        row.class_scope_id = Some(scope_id);
        cx.rows.symbols.push(row);
        let child = Child {
            name,
            kind: SymbolKind::Class,
            line_start,
            scope_local_id,
            class_scope_id: scope_id,
        };
        cx.record_class_heritage(child, class);
        cx.push_type_params(class.type_parameters.as_deref(), Some(name));
        cx.push_class_members(class, ClassOfMembers { name: Some(name), scope_id }, false);
    }

    pub(crate) fn enter_class_expression(&self, cx: &mut Context<'a>, class: &'a Class<'a>) {
        let own_name = class.id.as_ref().map(|id| id.name.as_str());
        let name = self
            .class_names
            .get(&class.unstable_address())
            .copied()
            .or(own_name)
            .or_else(|| cx.scopes.innermost_name());
        let (line_start, line_end) = cx.line_range(class.span);
        let scope_local_id = cx.scopes.declaration_id();
        cx.scopes.push(ScopeKind::Class, "", (line_start, line_end));
        let scope_id = cx.scopes.declaration_id();
        let child = Child {
            name: name.unwrap_or("(anonymous)"),
            kind: SymbolKind::Class,
            line_start,
            scope_local_id,
            class_scope_id: scope_id,
        };
        cx.record_class_heritage(child, class);
        cx.push_class_members(class, ClassOfMembers { name, scope_id }, true);
    }

    /// A function in a field that no class symbol listed.
    pub(crate) fn property_definition(
        &mut self,
        cx: &mut Context<'a>,
        field: &'a PropertyDefinition<'a>,
    ) {
        let Some(name) = cx.member_name(&field.key, field.computed) else { return };
        if let Some(value) = &field.value {
            self.note_class_name(value, name);
        }
        let Some(function) = held_function(field.value.as_ref()) else { return };
        if cx.notes(function.address()).named.is_some() {
            return;
        }
        let row = cx.field_row(field, name, cx.scopes.innermost_name());
        add_member(cx, function, MemberKind::Method, row);
    }
}

fn class_signature<'a>(cx: &Context<'a>, class: &'a Class<'a>, name: &str) -> &'a str {
    let mut text = format!("class {name}");
    cx.write_type_parameters(class.type_parameters.as_deref(), &mut text);
    if let Some(heritage) = &class.heritage
        && let Some(base) = identifier(&heritage.expression)
    {
        text.push_str(" extends ");
        text.push_str(base);
        cx.write_type_arguments(heritage.type_arguments.as_deref(), &mut text);
    }
    let bases = class.implements.iter().map(|base| (&base.expression, &base.type_arguments));
    cx.write_bases(" implements ", bases, &mut text);
    cx.keep(&text)
}

const fn accessibility(accessibility: Option<TSAccessibility>) -> &'static str {
    match accessibility {
        Some(TSAccessibility::Private) => "private ",
        Some(TSAccessibility::Protected) => "protected ",
        Some(TSAccessibility::Public) | None => "",
    }
}

type TypeArguments<'a> = Option<Box<'a, TSTypeParameterInstantiation<'a>>>;

impl<'a> Context<'a> {
    fn write_type_arguments(
        &self,
        given: Option<&'a TSTypeParameterInstantiation<'a>>,
        out: &mut String,
    ) {
        if let Some(arguments) = self.type_arguments_text(given) {
            out.push('<');
            out.push_str(arguments);
            out.push('>');
        }
    }

    /// ` extends Shop, Cart<Item>`: those with a plain name.
    pub(crate) fn write_bases(
        &self,
        keyword: &str,
        bases: impl Iterator<Item = (&'a TSTypeName<'a>, &'a TypeArguments<'a>)>,
        out: &mut String,
    ) {
        let mut separator = keyword;
        for (name, given) in bases {
            let Some(name) = type_identifier(name).filter(|name| !name.is_empty()) else {
                continue;
            };
            out.push_str(separator);
            out.push_str(name);
            self.write_type_arguments(given.as_deref(), out);
            separator = ", ";
        }
    }

    /// Of a class expression only the functions become symbols.
    fn push_class_members(
        &mut self,
        class: &'a Class<'a>,
        owner: ClassOfMembers<'a>,
        only_functions: bool,
    ) {
        let mut docs = FxHashMap::default();
        for member in &class.body.body {
            match member {
                ClassElement::MethodDefinition(method) => {
                    let is_abstract =
                        method.r#type == MethodDefinitionType::TSAbstractMethodDefinition;
                    if !(only_functions && is_abstract) {
                        self.push_method(method, owner, &mut docs);
                    }
                }
                ClassElement::PropertyDefinition(field) => {
                    let is_abstract =
                        field.r#type == PropertyDefinitionType::TSAbstractPropertyDefinition;
                    let is_function = !is_abstract && held_function(field.value.as_ref()).is_some();
                    if !only_functions || is_function {
                        self.push_field(field, owner);
                    }
                }
                _ => {}
            }
        }
    }

    fn push_method(
        &mut self,
        method: &'a MethodDefinition<'a>,
        owner: ClassOfMembers<'a>,
        docs: &mut FxHashMap<Overload<'a>, Option<&'a str>>,
    ) {
        let Some(name) = self.member_name(&method.key, method.computed) else { return };
        let function = FunctionValue::Function(&method.value);
        let is_abstract = method.r#type == MethodDefinitionType::TSAbstractMethodDefinition;
        let kind = match method.kind {
            MethodDefinitionKind::Get => SymbolKind::Getter,
            MethodDefinitionKind::Set => SymbolKind::Setter,
            MethodDefinitionKind::Method | MethodDefinitionKind::Constructor => SymbolKind::Method,
        };
        let prefix = [
            accessibility(method.accessibility),
            if is_abstract { "abstract " } else { "" },
            if method.r#static { "static " } else { "" },
            if function.is_async() { "async " } else { "" },
        ]
        .concat();
        let (line_start, line_end) = self.line_range(method.span);
        let own_doc = self.doc_before(method.span.start);
        let overload = (method.r#static, method.kind as u8, name);
        let doc_comment = if method.value.body.is_some() {
            let first_doc = docs.remove(&overload).flatten();
            own_doc.or(first_doc)
        } else {
            docs.entry(overload).or_insert(own_doc);
            own_doc
        };
        let mut row = SymbolRow {
            line_end,
            signature: self.function_signature(&prefix, name, function),
            doc_comment,
            parent_name: owner.name,
            scope_local_id: Some(owner.scope_id),
            class_scope_id: Some(owner.scope_id),
            body_line_count: (!is_abstract).then(|| line_end - line_start + 1),
            ..plain_symbol(name, kind, line_start)
        };
        self.place_key(&mut row, &method.key);
        self.describe_function(&mut row, function);
        let symbol = self.symbol_index();
        self.rows.symbols.push(row);
        if method.value.r#type == FunctionType::FunctionExpression {
            self.note(function.address()).symbol = Some(symbol);
        }
    }

    fn push_field(&mut self, field: &'a PropertyDefinition<'a>, owner: ClassOfMembers<'a>) {
        let Some(name) = self.member_name(&field.key, field.computed) else { return };
        let mut row = self.field_row(field, name, owner.name);
        row.scope_local_id = Some(owner.scope_id);
        row.class_scope_id = Some(owner.scope_id);
        let symbol = self.symbol_index();
        if let Some(function) = held_function(field.value.as_ref()) {
            let named = NamedFunction {
                name,
                line_start: row.line_start,
                line_end: row.line_end,
                symbol,
                member: Some(MemberKind::Method),
                is_inside_wrapper: false,
            };
            let notes = self.note(function.address());
            notes.symbol = Some(symbol);
            notes.named = Some(named);
        } else if field.value.is_some() {
            self.fields_with_value.insert(field.unstable_address(), symbol);
        }
        self.rows.symbols.push(row);
    }

    pub(crate) fn field_row(
        &self,
        field: &'a PropertyDefinition<'a>,
        name: &'a str,
        parent_name: Option<&'a str>,
    ) -> SymbolRow<'a> {
        let is_abstract = field.r#type == PropertyDefinitionType::TSAbstractPropertyDefinition;
        let prefix = [
            accessibility(field.accessibility),
            if is_abstract { "abstract " } else { "" },
            if field.r#static { "static " } else { "" },
            if field.readonly { "readonly " } else { "" },
        ]
        .concat();
        let (line_start, line_end) = self.line_range(field.span);
        let mut row = SymbolRow {
            line_end,
            doc_comment: self.doc_before(field.span.start),
            parent_name,
            ..plain_symbol(name, SymbolKind::Property, line_start)
        };
        self.place_key(&mut row, &field.key);
        if let Some(function) = held_function(field.value.as_ref()) {
            let prefix = if function.is_async() { prefix + "async " } else { prefix };
            row.kind = SymbolKind::Method;
            row.signature = self.function_signature(&prefix, name, function);
            row.body_line_count = Some(line_end - line_start + 1);
            self.describe_function(&mut row, function);
            return row;
        }
        let written = annotation(field.type_annotation.as_deref());
        row.signature = self.typed_signature(&prefix, name, "", written);
        row.value = self.literal_value(field.value.as_ref());
        row.value_type = match written {
            Some(_) => annotated_type(self, written, MEMBER_NAMES),
            None => field.value.as_ref().and_then(|value| value_type_of(self, value, MEMBER_NAMES)),
        };
        row
    }

    fn typed_signature(
        &self,
        prefix: &str,
        name: &'a str,
        params: &str,
        written: Option<&'a TSType<'a>>,
    ) -> &'a str {
        let text = written.map(|written| self.type_text(written));
        if text.is_none() && prefix.is_empty() && params.is_empty() {
            return name;
        }
        let colon = if text.is_some() { ": " } else { "" };
        self.arena.alloc_concat_strs_array([prefix, name, params, colon, text.unwrap_or_default()])
    }

    pub(crate) fn push_interface_member(&mut self, member: &'a TSSignature<'a>, owner: Child<'a>) {
        let (key, is_computed, span) = match member {
            TSSignature::TSMethodSignature(method) => (&method.key, method.computed, method.span),
            TSSignature::TSPropertySignature(property) => {
                (&property.key, property.computed, property.span)
            }
            _ => return,
        };
        let Some(name) = self.member_name(key, is_computed) else { return };
        let mut row = SymbolRow {
            doc_comment: self.doc_before(span.start),
            parent_name: Some(owner.name),
            scope_local_id: Some(owner.class_scope_id),
            class_scope_id: Some(owner.class_scope_id),
            ..self.spanned_symbol(name, SymbolKind::Property, span)
        };
        self.place_key(&mut row, key);
        match member {
            TSSignature::TSMethodSignature(method) => {
                let params = Params::of(method.this_param.as_deref(), &method.params);
                let returned = annotation(method.return_type.as_deref());
                let type_parameters = method.type_parameters.as_deref();
                let mut text = String::new();
                self.write_type_parameters(type_parameters, &mut text);
                write_parameters(params, &mut text);
                row.kind = match method.kind {
                    TSMethodSignatureKind::Method => SymbolKind::Method,
                    TSMethodSignatureKind::Get => SymbolKind::Getter,
                    TSMethodSignatureKind::Set => SymbolKind::Setter,
                };
                row.signature = self.typed_signature("", name, &text, returned);
                row.value_type = annotated_result(self, type_parameters, params, returned);
                row.param_count = Some(params.count());
                row.return_type = returned.map(|returned| self.type_text(returned));
            }
            TSSignature::TSPropertySignature(property) => {
                let written = annotation(property.type_annotation.as_deref());
                row.signature = self.typed_signature("", name, "", written);
                row.value_type = annotated_type(self, written, MEMBER_NAMES);
            }
            _ => {}
        }
        self.rows.symbols.push(row);
    }

    fn spanned_symbol(&self, name: &'a str, kind: SymbolKind, span: Span) -> SymbolRow<'a> {
        let (line_start, line_end) = self.line_range(span);
        SymbolRow { line_end, ..plain_symbol(name, kind, line_start) }
    }

    /// What `type Shop = { … }` and `interface Shop { … }` hold.
    /// Of `{ … }`, and of each one in `A & { … }`.
    pub(crate) fn push_members_of_type(&mut self, written: &'a TSType<'a>, symbol_name: &'a str) {
        let parts = match written {
            TSType::TSIntersectionType(intersection) => &intersection.types[..],
            // `{ kind: "a" } | { kind: "b" }`
            TSType::TSUnionType(union) => &union.types[..],
            whole => std::slice::from_ref(whole),
        };
        for part in parts {
            if let TSType::TSTypeLiteral(literal) = part {
                self.push_type_members(&literal.members, symbol_name);
            }
        }
    }

    pub(crate) fn push_type_members(
        &mut self,
        members: &'a [TSSignature<'a>],
        symbol_name: &'a str,
    ) {
        for member in members {
            let (key, is_optional, is_readonly, start) = match member {
                TSSignature::TSMethodSignature(method) => {
                    (&method.key, method.optional, false, method.span.start)
                }
                TSSignature::TSPropertySignature(property) => {
                    (&property.key, property.optional, property.readonly, property.span.start)
                }
                _ => continue,
            };
            let Some(name) = self.property_key_name(key) else { continue };
            let row = TypeMemberRow {
                symbol_name,
                name,
                type_text: self.member_type_text(member),
                is_optional,
                is_readonly,
                doc_comment: self.doc_before(start),
                line_start: self.lines.line(start),
            };
            self.rows.type_members.push(row);
        }
    }
}
