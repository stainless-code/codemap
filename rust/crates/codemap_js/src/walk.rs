//! The one walk over the tree. It visits nodes in the order of the ESTree visitor
//! of the npm package, because the order of the rows comes from it, and asks the
//! extractors in the order that the TypeScript version has.
//!
//! What isn't here has the same order in oxc and no extractor that asks for it.

use oxc::allocator::{Address, UnstableAddress};
use oxc::ast::ast::{
    AccessorProperty, AccessorPropertyType, ArrowFunctionExpression, AssignmentExpression,
    AssignmentTarget, AssignmentTargetProperty, AssignmentTargetPropertyIdentifier,
    AssignmentTargetPropertyProperty, AssignmentTargetWithDefault, AwaitExpression,
    BinaryExpression, BinaryOperator, BindingIdentifier, BindingPattern, BindingProperty,
    BlockStatement, BreakStatement, CallExpression, CatchClause, CatchParameter, Class, ClassType,
    ConditionalExpression, ContinueStatement, DebuggerStatement, Declaration, Decorator,
    DoWhileStatement, ExportAllDeclaration, ExportDeclaration, ExportFromDeclaration,
    ExportNamedDeclaration, ExportSpecifier, Expression, ForInStatement, ForOfStatement,
    ForStatement, ForStatementInit, FormalParameter, FormalParameters, Function, FunctionType,
    IdentifierName, IdentifierReference, IfStatement, ImportAttribute, ImportExpression,
    ImportSpecifier, JSXClosingElement, JSXElement, JSXElementName, JSXFragment, JSXIdentifier,
    JSXMemberExpression, JSXMemberExpressionObject, JSXOpeningElement, LabelIdentifier,
    LogicalExpression, MemberExpression, MethodDefinition, MethodDefinitionKind,
    MethodDefinitionType, NewExpression, ObjectAssignmentTarget, ObjectProperty,
    PrivateInExpression, Program, PropertyDefinition, PropertyDefinitionType, ReturnStatement,
    SpreadElement, Statement, StaticBlock, SwitchCase, SwitchStatement, TSAsExpression,
    TSCallSignatureDeclaration, TSClassImplements, TSConditionalType,
    TSConstructSignatureDeclaration, TSConstructorType, TSEnumDeclaration,
    TSExternalModuleDeclaration, TSFunctionType, TSGlobalDeclaration, TSImportEqualsDeclaration,
    TSImportType, TSImportTypeQualifiedName, TSImportTypeQualifier, TSIndexSignature,
    TSIndexSignatureName, TSIndexedAccessType, TSInferType, TSInterfaceDeclaration,
    TSInterfaceHeritage, TSMappedType, TSMethodSignature, TSNamedTupleMember,
    TSNamespaceDeclaration, TSNamespaceExportDeclaration, TSPropertySignature, TSQualifiedName,
    TSSatisfiesExpression, TSThisParameter, TSTypeAliasDeclaration, TSTypeAnnotation, TSTypeName,
    TSTypeParameter, TSTypeParameterDeclaration, TSTypeQuery, TSTypeReference, ThrowStatement,
    TryStatement, UnaryExpression, UpdateExpression, VariableDeclaration, VariableDeclarationKind,
    VariableDeclarator, WhileStatement,
};
use oxc::ast_visit::{Visit, walk};
use oxc::span::{GetSpan, Span};
use oxc::syntax::scope::ScopeFlags;

use crate::ast::{FunctionValue, Params, declared_name, pattern_span, type_identifier};
use crate::augmentations::push_names_of_augmented;
use crate::behavior::Behavior;
use crate::body_hash::CanonicalText;
use crate::calls::Call;
use crate::complexity::{Complexity, NOTHING};
use crate::components::Components;
use crate::context::{Context, MemberKind, NamedFunction};
use crate::dynamic_imports::DynamicImports;
use crate::function_results::{FunctionResults, note_then_callback};
use crate::jsdoc_types::push_types_in_docs;
use crate::jsx::Jsx;
use crate::patterns::Owner;
use crate::references::References;
use crate::requires::Requires;
use crate::rows::{OwnerKind, ScopeKind, SymbolKind};
use crate::scopes::NewScope;
use crate::symbols::Symbols;
use crate::tests::Tests;
use crate::unindexed::Space;

pub(crate) struct Walk<'a> {
    pub cx: Context<'a>,
    pub symbols: Symbols<'a>,
    results: FunctionResults<'a>,
    pub complexity: Complexity,
    body_text: CanonicalText,
    pub components: Components<'a>,
    pub references: References<'a>,
    pub jsx: Jsx,
    pub imports: DynamicImports<'a>,
    requires: Requires<'a>,
    pub behavior: Behavior,
    tests: Tests,
}

const UNNAMED: Owner<'static> = Owner { name: None, kind: OwnerKind::Function };

/// What stands behind a pattern: `?` and the type.
#[derive(Clone, Copy)]
struct Behind<'a> {
    decorators: &'a [Decorator<'a>],
    is_optional: bool,
    type_annotation: Option<&'a TSTypeAnnotation<'a>>,
}

impl<'a> Behind<'a> {
    const NOTHING: Self = Self { decorators: &[], is_optional: false, type_annotation: None };

    const fn of(type_annotation: Option<&'a TSTypeAnnotation<'a>>) -> Self {
        Self { type_annotation, ..Self::NOTHING }
    }
}

impl<'a> Walk<'a> {
    pub(crate) fn new(cx: Context<'a>, is_ts: bool) -> Self {
        Self {
            references: References::new(&cx),
            tests: Tests::of(&cx),
            symbols: Symbols::default(),
            results: FunctionResults::default(),
            complexity: Complexity::default(),
            body_text: CanonicalText::new(is_ts),
            components: Components::default(),
            jsx: Jsx::default(),
            imports: DynamicImports::default(),
            requires: Requires::default(),
            behavior: Behavior::default(),
            cx,
        }
    }

    fn identifier(&mut self, name: &'a str, span: Span) {
        self.references.identifier(&mut self.cx, name, span, false);
    }

    /// `place` is where ESTree sees the pattern, which may start before its name.
    fn pattern(&mut self, pattern: &'a BindingPattern<'a>, place: Span, behind: Behind<'a>) {
        match pattern {
            BindingPattern::BindingIdentifier(identifier) => {
                let name = identifier.name.as_str();
                let is_followed = behind.is_optional || behind.type_annotation.is_some();
                self.references.identifier(&mut self.cx, name, place, is_followed);
                self.decorators(behind.decorators);
            }
            BindingPattern::ObjectPattern(object) => {
                self.references.object_pattern(&mut self.cx, object);
                self.decorators(behind.decorators);
                walk::walk_object_pattern(self, object);
            }
            BindingPattern::ArrayPattern(array) => {
                self.decorators(behind.decorators);
                walk::walk_array_pattern(self, array);
            }
            BindingPattern::AssignmentPattern(it) => {
                self.default_value(&it.left, Behind::NOTHING, &it.right, &[]);
            }
        }
        if let Some(annotation) = behind.type_annotation {
            self.visit_ts_type_annotation(annotation);
        }
    }

    fn default_value(
        &mut self,
        left: &'a BindingPattern<'a>,
        behind: Behind<'a>,
        right: &'a Expression<'a>,
        decorators: &'a [Decorator<'a>],
    ) {
        if let BindingPattern::BindingIdentifier(identifier) = left {
            self.references.default_value(identifier.span);
        }
        self.decorators(decorators);
        self.pattern(left, left.span(), behind);
        self.visit_expression(right);
    }

    fn decorators(&mut self, decorators: &'a [Decorator<'a>]) {
        for decorator in decorators {
            self.visit_decorator(decorator);
        }
    }

    fn enter_named_function(&mut self, function: FunctionValue<'a>, named: NamedFunction<'a>) {
        let Self { cx, .. } = self;
        let kind = match (named.member, function) {
            (Some(_), _) => ScopeKind::Method,
            (None, FunctionValue::Arrow(_)) => ScopeKind::Arrow,
            (None, FunctionValue::Function(_)) => ScopeKind::Function,
        };
        let owner_kind = match (named.member, function) {
            (Some(MemberKind::Method), _) => OwnerKind::Method,
            (Some(MemberKind::Getter), _) => OwnerKind::Getter,
            (Some(MemberKind::Setter), _) => OwnerKind::Setter,
            (None, FunctionValue::Arrow(_)) => OwnerKind::Arrow,
            (None, FunctionValue::Function(_)) => OwnerKind::Function,
        };
        if named.member.is_some() {
            cx.record_creation(named.symbol);
        }
        cx.scopes.push_scope(&NewScope {
            name: named.name,
            kind,
            line_start: named.line_start,
            line_end: named.line_end,
            is_member: named.member.is_some(),
        });
        cx.scopes.set_symbol(Some(named.symbol));
        if named.member.is_some() {
            cx.symbol_mut(named.symbol).scope_local_id = Some(cx.scopes.declaration_id());
        }
        cx.push_type_params(function.type_parameters(), Some(named.name));
        cx.push_params(function.params(), Owner { name: Some(named.name), kind: owner_kind });
    }

    /// Functions without a name have a scope, but nothing in the index to call.
    pub(crate) fn enter_unnamed_function(&mut self, function: FunctionValue<'a>, kind: ScopeKind) {
        let lines = self.cx.line_range(function.span());
        self.cx.scopes.push(kind, "", lines);
        self.cx.push_params(function.params(), UNNAMED);
    }

    fn hash_body(&mut self, function: FunctionValue<'a>) {
        let Some(symbol) = self.cx.notes(function.address()).symbol else { return };
        let row = &self.cx.rows.symbols[symbol as usize];
        let has_hash = matches!(
            row.kind,
            SymbolKind::Function | SymbolKind::Method | SymbolKind::Getter | SymbolKind::Setter
        );
        if !has_hash || row.body_line_count.is_none_or(|lines| lines < 2) {
            return;
        }
        let hash = match function {
            FunctionValue::Arrow(arrow) => self.body_text.hash(&arrow.body),
            FunctionValue::Function(function) => match &function.body {
                Some(body) => self.body_text.hash(body),
                None => return,
            },
        };
        self.cx.symbol_mut(symbol).body_hash = Some(self.cx.arena.alloc_str(&hash));
    }

    fn function_declaration(&mut self, it: &'a Function<'a>, flags: ScopeFlags) {
        let function = FunctionValue::Function(it);
        let name = declared_name(it.id.as_ref());
        let symbol = self.symbols.enter_function(&mut self.cx, it, &mut self.components);
        if symbol.is_some() {
            self.complexity.enter_function(symbol);
        }
        self.cx.this_class.enter_function_with_own_this();
        self.results.declare_name(name);
        self.results.enter(&self.cx, function);
        if let Some(id) = &it.id {
            self.references.no_read(id.span.start);
        }
        self.imports.enter_function(it.r#async);
        self.behavior.enter_function();

        walk::walk_function(self, it, flags);

        if let Some(name) = name {
            self.cx.scopes.pop_if(name);
        }
        self.complexity.exit_function(&mut self.cx.rows.symbols);
        self.cx.this_class.exit();
        self.results.exit(&mut self.cx, function);
        self.hash_body(function);
        if let Some(name) = name {
            self.components.exit(&mut self.cx, name, Some(function));
        }
        self.imports.exit_function(it.r#async);
        self.behavior.exit_function();
    }

    /// `function save(): void;`
    fn function_signature(&mut self, it: &'a Function<'a>, flags: ScopeFlags) {
        let name = declared_name(it.id.as_ref());
        self.symbols.enter_signature(&mut self.cx, it, &mut self.components);
        self.results.note_signature(&self.cx, name);
        let has_scope = self.cx.notes(it.unstable_address()).has_scope;
        if has_scope {
            self.references.unindexed.enter(self.cx.scopes.lookup_id());
            if let Some(id) = &it.id {
                self.references.no_read(id.span.start);
            }
        } else {
            self.enter_signature(
                it.type_parameters.as_deref(),
                it.this_param.as_deref(),
                &it.params,
            );
        }

        walk::walk_function(self, it, flags);

        if has_scope {
            self.cx.scopes.pop();
        }
        self.references.unindexed.exit();
    }

    fn function_expression(&mut self, it: &'a Function<'a>, flags: ScopeFlags) {
        let function = FunctionValue::Function(it);
        let notes = self.cx.notes(function.address());
        let is_unnamed = notes.named.is_none() && !notes.has_scope;
        if !notes.keeps_this {
            self.cx.this_class.enter_function_with_own_this();
        }
        self.results.enter(&self.cx, function);
        if let Some(named) = notes.named {
            self.enter_named_function(function, named);
        }
        self.complexity.enter_function(notes.symbol);
        if is_unnamed {
            self.enter_unnamed_function(function, ScopeKind::Function);
        }
        self.components.enter_wrapped(&self.cx, function);
        let own_scope = self.cx.scopes.row(self.cx.scopes.lookup_id());
        self.references.unindexed.enter(own_scope.parent_local_id.unwrap_or(0));
        let has_type_params =
            notes.named.is_some() || (notes.has_scope && function.params().count() > 0);
        if !has_type_params {
            self.references.unindexed.add_type_parameters(function.type_parameters());
        }
        if let Some(id) = &it.id {
            self.references.unindexed.add(id.name.as_str(), Space::Value);
        }
        self.imports.enter_function(it.r#async);
        self.behavior.enter_function();

        walk::walk_function(self, it, flags);

        if !notes.keeps_this {
            self.cx.this_class.exit();
        }
        self.results.exit(&mut self.cx, function);
        if let Some(named) = notes.named {
            self.cx.scopes.pop_if(named.name);
        }
        self.complexity.exit_function(&mut self.cx.rows.symbols);
        self.hash_body(function);
        if is_unnamed {
            self.cx.scopes.pop_and_name(declared_name(it.id.as_ref()));
        }
        self.components.exit_wrapped(&mut self.cx, function);
        self.references.unindexed.exit();
        self.imports.exit_function(it.r#async);
        self.behavior.exit_function();
    }

    /// A method without a body: a signature, or an abstract one.
    fn empty_function(&mut self, it: &'a Function<'a>, flags: ScopeFlags) {
        let has_scope = self.cx.notes(it.unstable_address()).has_scope;
        let params = Params::of(it.this_param.as_deref(), &it.params);
        if has_scope {
            self.references.unindexed.enter(self.cx.scopes.lookup_id());
            if params.count() == 0 {
                self.references.unindexed.add_type_parameters(it.type_parameters.as_deref());
            }
        } else {
            self.enter_signature(
                it.type_parameters.as_deref(),
                it.this_param.as_deref(),
                &it.params,
            );
        }
        walk::walk_function(self, it, flags);
        self.references.unindexed.exit();
    }

    fn enter_signature(
        &mut self,
        type_parameters: Option<&'a TSTypeParameterDeclaration<'a>>,
        this: Option<&'a TSThisParameter<'a>>,
        params: &'a FormalParameters<'a>,
    ) {
        let params = Params::of(this, params);
        self.references.unindexed.enter_signature(&self.cx, type_parameters, params);
    }

    fn class_declaration(&mut self, it: &'a Class<'a>) {
        let Some(id) = &it.id else {
            // `export default class {}`
            self.cx.class_decorators(it);
            self.class_expression(it);
            return;
        };
        let name = declared_name(Some(id));
        self.symbols.enter_class(&mut self.cx, it);
        self.cx.this_class.enter_class(Some(self.cx.scopes.declaration_id()));
        self.results.declare_name(name);
        self.references.no_read(id.span.start);
        self.cx.class_decorators(it);
        walk::walk_class(self, it);
        if let Some(name) = name {
            self.cx.scopes.pop_if(name);
        }
        self.cx.this_class.exit_class();
    }

    fn class_expression(&mut self, it: &'a Class<'a>) {
        self.symbols.enter_class_expression(&mut self.cx, it);
        self.cx.this_class.enter_class(Some(self.cx.scopes.declaration_id()));
        self.references.unindexed.enter(self.cx.scopes.lookup_id());
        self.references.unindexed.add_type_parameters(it.type_parameters.as_deref());
        if let Some(id) = &it.id {
            self.references.unindexed.add(id.name.as_str(), Space::Value);
            self.references.unindexed.add(id.name.as_str(), Space::Type);
        }
        walk::walk_class(self, it);
        self.cx.scopes.pop();
        self.cx.this_class.exit_class();
        self.references.unindexed.exit();
    }

    /// `this` in the function of a member is the class of the member.
    fn enter_member(&mut self, is_static: bool, value: Option<&'a Function<'a>>) {
        self.cx.this_class.enter_member(is_static);
        if let Some(function) = value
            && function.r#type == FunctionType::FunctionExpression
            && function.this_param.is_none()
        {
            self.cx.note(function.unstable_address()).keeps_this = true;
        }
    }

    fn method(&mut self, it: &'a MethodDefinition<'a>) {
        let name = self.cx.member_name(&it.key, it.computed);
        self.enter_member(it.r#static, Some(&it.value));
        if let Some(name) = name {
            self.enter_method_scope(it, name);
        }
        self.references.key(&it.key, it.computed);
        self.imports.enter_function(it.value.r#async);
        self.cx.method_decorators(it);
        walk::walk_method_definition(self, it);
        self.cx.this_class.exit();
        if let Some(name) = name {
            self.cx.scopes.pop_if(name);
        }
        self.imports.exit_function(it.value.r#async);
    }

    fn enter_method_scope(&mut self, it: &'a MethodDefinition<'a>, name: &'a str) {
        let Self { cx, .. } = self;
        let function = FunctionValue::Function(&it.value);
        let lines = cx.line_range(it.span);
        cx.scopes.push(ScopeKind::Method, name, lines);
        cx.scopes.set_symbol(cx.notes(function.address()).symbol);
        cx.note(function.address()).has_scope = true;
        let owner = match it.kind {
            MethodDefinitionKind::Constructor => Owner {
                name: cx.scopes.class_around(cx.scopes.declaration_id()).or(Some(name)),
                kind: OwnerKind::Constructor,
            },
            MethodDefinitionKind::Get => Owner { name: Some(name), kind: OwnerKind::Getter },
            MethodDefinitionKind::Set => Owner { name: Some(name), kind: OwnerKind::Setter },
            MethodDefinitionKind::Method => Owner { name: Some(name), kind: OwnerKind::Method },
        };
        cx.push_type_params(function.type_parameters(), Some(name));
        cx.push_params(function.params(), owner);
    }

    fn field(&mut self, it: &'a PropertyDefinition<'a>) {
        self.symbols.property_definition(&mut self.cx, it);
        self.enter_member(it.r#static, member_function(it.value.as_ref()));
        self.references.key(&it.key, it.computed);
        self.cx.field_decorators(it);
        self.decorators(&it.decorators);
        // Decorators run outside of the field.
        if let Some(&symbol) = self.cx.fields_with_value.get(&it.unstable_address()) {
            let name = self.cx.rows.symbols[symbol as usize].name;
            self.cx.scopes.enter_field(name, symbol);
        }
        self.visit_property_key(&it.key);
        if let Some(annotation) = &it.type_annotation {
            self.visit_ts_type_annotation(annotation);
        }
        if let Some(value) = &it.value {
            self.visit_expression(value);
        }
        self.cx.this_class.exit();
        if let Some(field) = self.cx.scopes.exit_field().filter(|field| field.has_function) {
            self.cx.record_creation(field.symbol);
        }
    }

    /// Only one that declares something gets a scope.
    fn enter_block(&mut self, span: Span, body: &[Statement<'a>]) {
        if declares_in_block(body) {
            self.cx.scopes.push_block(self.cx.line_range(span));
        }
    }

    fn exit_block(&mut self, body: &[Statement<'a>]) {
        if declares_in_block(body) {
            self.cx.scopes.pop();
        }
    }

    fn enter_loop(&mut self, span: Span, body: &Statement<'a>, runs_once: Option<Span>) {
        self.complexity.enter_nested(span.start, [body.span(), NOTHING]);
        self.behavior.enter_loop(runs_once);
    }

    fn exit_loop(&mut self) {
        self.complexity.exit_nested();
        self.behavior.exit_loop();
    }

    /// For what only the whole file can say.
    pub(crate) fn finish_program(&mut self, it: &Program<'a>) {
        self.imports.exit_program(&mut self.cx, it);
        push_types_in_docs(&mut self.cx);
        push_names_of_augmented(&mut self.cx, &self.symbols.modules.augmentations);
    }

    /// `a.b` behind `implements` is a member expression in ESTree.
    fn heritage_name(&mut self, name: &'a TSTypeName<'a>) {
        match name {
            TSTypeName::IdentifierReference(name) => {
                self.identifier(name.name.as_str(), name.span);
            }
            TSTypeName::QualifiedName(name) => {
                self.references.heritage_member(&mut self.cx, name);
                self.heritage_name(&name.left);
            }
            TSTypeName::ThisExpression(_) => {}
        }
    }
}

fn member_function<'a>(value: Option<&'a Expression<'a>>) -> Option<&'a Function<'a>> {
    match value? {
        Expression::FunctionExpression(function) => Some(function),
        _ => None,
    }
}

impl<'a> Visit<'a> for Walk<'a> {
    fn visit_program(&mut self, it: &Program<'a>) {
        let it = self.alloc(it);
        self.symbols.program(&self.cx, it);
        walk::walk_program(self, it);
        self.finish_program(it);
    }

    // Names

    fn visit_identifier_name(&mut self, it: &IdentifierName<'a>) {
        self.identifier(it.name.as_str(), it.span);
    }

    fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
        self.identifier(it.name.as_str(), it.span);
    }

    fn visit_binding_identifier(&mut self, it: &BindingIdentifier<'a>) {
        self.identifier(it.name.as_str(), it.span);
    }

    fn visit_label_identifier(&mut self, _: &LabelIdentifier<'a>) {}

    fn visit_ts_this_parameter(&mut self, it: &TSThisParameter<'a>) {
        let is_followed = it.type_annotation.is_some();
        self.references.identifier(&mut self.cx, "this", it.this_span, is_followed);
        walk::walk_ts_this_parameter(self, it);
    }

    fn visit_ts_index_signature_name(&mut self, it: &TSIndexSignatureName<'a>) {
        self.references.identifier(&mut self.cx, it.name.as_str(), it.span, true);
        walk::walk_ts_index_signature_name(self, it);
    }

    // Functions and classes

    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        let it = self.alloc(it);
        match it.r#type {
            FunctionType::FunctionDeclaration => self.function_declaration(it, flags),
            FunctionType::FunctionExpression => self.function_expression(it, flags),
            FunctionType::TSDeclareFunction => self.function_signature(it, flags),
            FunctionType::TSEmptyBodyFunctionExpression => self.empty_function(it, flags),
        }
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        let it = self.alloc(it);
        let function = FunctionValue::Arrow(it);
        let notes = self.cx.notes(function.address());
        self.results.enter(&self.cx, function);
        match notes.named {
            Some(named) => self.enter_named_function(function, named),
            None => self.enter_unnamed_function(function, ScopeKind::Arrow),
        }
        self.complexity.enter_function(notes.symbol);
        self.components.enter_wrapped(&self.cx, function);
        self.references.unindexed.enter(self.cx.scopes.lookup_id());
        if notes.named.is_none() {
            self.references.unindexed.add_type_parameters(function.type_parameters());
        }
        self.imports.enter_function(it.r#async);
        self.behavior.enter_function();

        walk::walk_arrow_function_expression(self, it);

        self.results.exit(&mut self.cx, function);
        self.cx.scopes.pop_if(notes.named.map_or("", |named| named.name));
        self.complexity.exit_function(&mut self.cx.rows.symbols);
        self.hash_body(function);
        self.components.exit_wrapped(&mut self.cx, function);
        self.references.unindexed.exit();
        self.imports.exit_function(it.r#async);
        self.behavior.exit_function();
    }

    fn visit_formal_parameter(&mut self, it: &FormalParameter<'a>) {
        let it = self.alloc(it);
        let is_property = it.has_modifier();
        if is_property {
            self.decorators(&it.decorators);
        }
        let decorators = if is_property { &[][..] } else { &it.decorators };
        let written = Behind::of(it.type_annotation.as_deref());
        if let Some(right) = &it.initializer {
            self.default_value(&it.pattern, written, right, decorators);
        } else {
            let behind = Behind { decorators, is_optional: it.optional, ..written };
            self.pattern(&it.pattern, pattern_span(it), behind);
        }
    }

    fn visit_class(&mut self, it: &Class<'a>) {
        let it = self.alloc(it);
        match it.r#type {
            ClassType::ClassDeclaration => self.class_declaration(it),
            ClassType::ClassExpression => self.class_expression(it),
        }
    }

    fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
        let it = self.alloc(it);
        match it.r#type {
            MethodDefinitionType::MethodDefinition => self.method(it),
            // The ESTree visitor doesn't look at the decorators of an abstract method.
            MethodDefinitionType::TSAbstractMethodDefinition => {
                self.references.key(&it.key, it.computed);
                self.visit_property_key(&it.key);
                self.visit_function(&it.value, ScopeFlags::Function);
            }
        }
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        let it = self.alloc(it);
        match it.r#type {
            PropertyDefinitionType::PropertyDefinition => self.field(it),
            // Nor at the value of an abstract field.
            PropertyDefinitionType::TSAbstractPropertyDefinition => {
                self.references.key(&it.key, it.computed);
                self.decorators(&it.decorators);
                self.visit_property_key(&it.key);
                if let Some(annotation) = &it.type_annotation {
                    self.visit_ts_type_annotation(annotation);
                }
            }
        }
    }

    fn visit_accessor_property(&mut self, it: &AccessorProperty<'a>) {
        let it = self.alloc(it);
        self.references.key(&it.key, it.computed);
        if it.r#type == AccessorPropertyType::AccessorProperty {
            self.enter_member(it.r#static, member_function(it.value.as_ref()));
            walk::walk_accessor_property(self, it);
            self.cx.this_class.exit();
            return;
        }
        self.decorators(&it.decorators);
        self.visit_property_key(&it.key);
        if let Some(annotation) = &it.type_annotation {
            self.visit_ts_type_annotation(annotation);
        }
    }

    fn visit_static_block(&mut self, it: &StaticBlock<'a>) {
        self.enter_member(true, None);
        self.enter_block(it.span, &it.body);
        walk::walk_static_block(self, it);
        self.exit_block(&it.body);
        self.cx.this_class.exit();
    }

    // Variables and patterns

    fn visit_variable_declaration(&mut self, it: &VariableDeclaration<'a>) {
        let it = self.alloc(it);
        self.symbols.variables(&mut self.cx, it);
        walk::walk_variable_declaration(self, it);
    }

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        let it = self.alloc(it);
        self.results.declare_variable(it);
        self.references.variable(&self.cx, it);
        self.requires.variable(it);
        self.cx.mark_env_variable(it);
        self.components.enter_variable(&self.cx, it);
        self.pattern(&it.id, it.id.span(), Behind::of(it.type_annotation.as_deref()));
        if let Some(init) = &it.init {
            self.visit_expression(init);
        }
        self.components.exit_variable(&mut self.cx, it);
    }

    fn visit_binding_pattern(&mut self, it: &BindingPattern<'a>) {
        let it = self.alloc(it);
        self.pattern(it, it.span(), Behind::NOTHING);
    }

    fn visit_catch_parameter(&mut self, it: &CatchParameter<'a>) {
        let it = self.alloc(it);
        let written = Behind::of(it.type_annotation.as_deref());
        self.pattern(&it.pattern, it.pattern.span(), written);
    }

    fn visit_binding_property(&mut self, it: &BindingProperty<'a>) {
        self.references.property(&it.key, it.shorthand, it.computed);
        walk::walk_binding_property(self, it);
    }

    fn visit_object_property(&mut self, it: &ObjectProperty<'a>) {
        let it = self.alloc(it);
        self.symbols.object_property(&mut self.cx, it);
        self.references.property(&it.key, it.shorthand, it.computed);
        walk::walk_object_property(self, it);
    }

    fn visit_object_assignment_target(&mut self, it: &ObjectAssignmentTarget<'a>) {
        let it = self.alloc(it);
        for property in &it.properties {
            if let AssignmentTargetProperty::AssignmentTargetPropertyProperty(property) = property {
                self.references.pattern_key(&mut self.cx, &property.name, property.computed);
            }
        }
        walk::walk_object_assignment_target(self, it);
    }

    fn visit_assignment_target_property_identifier(
        &mut self,
        it: &AssignmentTargetPropertyIdentifier<'a>,
    ) {
        self.references.shorthand(it.binding.span);
        self.visit_identifier_reference(&it.binding);
        if let Some(init) = &it.init {
            self.visit_expression(init);
        }
    }

    fn visit_assignment_target_property_property(
        &mut self,
        it: &AssignmentTargetPropertyProperty<'a>,
    ) {
        self.references.property(&it.name, false, it.computed);
        walk::walk_assignment_target_property_property(self, it);
    }

    fn visit_assignment_target_with_default(&mut self, it: &AssignmentTargetWithDefault<'a>) {
        if let AssignmentTarget::AssignmentTargetIdentifier(left) = &it.binding {
            self.references.default_value(left.span);
        }
        walk::walk_assignment_target_with_default(self, it);
    }

    // Expressions

    fn visit_assignment_expression(&mut self, it: &AssignmentExpression<'a>) {
        let it = self.alloc(it);
        Symbols::assignment(&mut self.cx, it);
        self.references.assignment(&self.cx, it);
        self.cx.note_side_effect();
        walk::walk_assignment_expression(self, it);
    }

    fn visit_update_expression(&mut self, it: &UpdateExpression<'a>) {
        let it = self.alloc(it);
        self.references.write_simple(&self.cx, &it.argument, false);
        self.cx.note_side_effect();
        walk::walk_update_expression(self, it);
    }

    fn visit_unary_expression(&mut self, it: &UnaryExpression<'a>) {
        let it = self.alloc(it);
        self.references.unary(&self.cx, it);
        walk::walk_unary_expression(self, it);
    }

    fn visit_binary_expression(&mut self, it: &BinaryExpression<'a>) {
        let it = self.alloc(it);
        if it.operator == BinaryOperator::In {
            self.references.take_nothing(&self.cx, &it.right);
        }
        walk::walk_binary_expression(self, it);
    }

    fn visit_private_in_expression(&mut self, it: &PrivateInExpression<'a>) {
        let it = self.alloc(it);
        self.references.take_nothing(&self.cx, &it.right);
        walk::walk_private_in_expression(self, it);
    }

    fn visit_logical_expression(&mut self, it: &LogicalExpression<'a>) {
        self.complexity.logical(it);
        walk::walk_logical_expression(self, it);
    }

    fn visit_conditional_expression(&mut self, it: &ConditionalExpression<'a>) {
        let parts = [it.consequent.span(), it.alternate.span()];
        self.complexity.enter_nested(it.span.start, parts);
        walk::walk_conditional_expression(self, it);
        self.complexity.exit_nested();
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let it = self.alloc(it);
        note_then_callback(&mut self.cx, it);
        self.cx.record_call(&Call {
            callee: &it.callee,
            arguments: &it.arguments,
            is_optional: it.optional,
            is_new: false,
        });
        self.components.note_call(&it.callee);
        self.references.call(&self.cx, it);
        self.imports.call(&mut self.cx, it);
        self.requires.call(&mut self.cx, it);
        self.cx.note_side_effect();
        self.cx.mark_console(it);
        self.cx.mark_env_call(it);
        self.tests.enter_call(&mut self.cx, it);
        walk::walk_call_expression(self, it);
        self.tests.exit_call(it);
    }

    fn visit_new_expression(&mut self, it: &NewExpression<'a>) {
        let it = self.alloc(it);
        self.cx.record_call(&Call {
            callee: &it.callee,
            arguments: &it.arguments,
            is_optional: false,
            is_new: true,
        });
        self.cx.note_side_effect();
        walk::walk_new_expression(self, it);
    }

    fn visit_member_expression(&mut self, it: &MemberExpression<'a>) {
        let it = self.alloc(it);
        self.references.member(&mut self.cx, it);
        self.cx.mark_env_member(it);
        self.visit_expression(it.object());
        // The name behind a dot has its row already.
        if let MemberExpression::ComputedMemberExpression(it) = it {
            self.visit_expression(&it.expression);
        }
    }

    fn visit_await_expression(&mut self, it: &AwaitExpression<'a>) {
        let it = self.alloc(it);
        self.behavior.awaits(&mut self.cx, it);
        walk::walk_await_expression(self, it);
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        let it = self.alloc(it);
        self.imports.import(&mut self.cx, it);
        walk::walk_import_expression(self, it);
    }

    fn visit_spread_element(&mut self, it: &SpreadElement<'a>) {
        let it = self.alloc(it);
        self.references.spread(&self.cx, it);
        self.imports.spread(&self.cx, it);
        walk::walk_spread_element(self, it);
    }

    fn visit_ts_as_expression(&mut self, it: &TSAsExpression<'a>) {
        let it = self.alloc(it);
        self.references.typed_literal(&self.cx, &it.expression, &it.type_annotation);
        walk::walk_ts_as_expression(self, it);
    }

    fn visit_ts_satisfies_expression(&mut self, it: &TSSatisfiesExpression<'a>) {
        let it = self.alloc(it);
        self.references.typed_literal(&self.cx, &it.expression, &it.type_annotation);
        walk::walk_ts_satisfies_expression(self, it);
    }

    // Statements

    fn visit_block_statement(&mut self, it: &BlockStatement<'a>) {
        self.enter_block(it.span, &it.body);
        walk::walk_block_statement(self, it);
        self.exit_block(&it.body);
    }

    fn visit_for_statement(&mut self, it: &ForStatement<'a>) {
        let has_scope = matches!(&it.init, Some(ForStatementInit::VariableDeclaration(init))
            if init.kind != VariableDeclarationKind::Var);
        if has_scope {
            self.cx.scopes.push_block(self.cx.line_range(it.span));
        }
        self.enter_loop(it.span, &it.body, it.init.as_ref().map(GetSpan::span));
        walk::walk_for_statement(self, it);
        self.exit_loop();
        if has_scope {
            self.cx.scopes.pop();
        }
    }

    fn visit_for_in_statement(&mut self, it: &ForInStatement<'a>) {
        let it = self.alloc(it);
        self.cx.scopes.push(ScopeKind::For, "", self.cx.line_range(it.span));
        self.references.loop_variable(&self.cx, &it.left);
        self.references.take_nothing(&self.cx, &it.right);
        self.enter_loop(it.span, &it.body, Some(it.right.span()));
        walk::walk_for_in_statement(self, it);
        self.cx.scopes.pop_if("");
        self.exit_loop();
    }

    fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
        let it = self.alloc(it);
        self.cx.scopes.push(ScopeKind::For, "", self.cx.line_range(it.span));
        self.references.loop_variable(&self.cx, &it.left);
        self.enter_loop(it.span, &it.body, Some(it.right.span()));
        walk::walk_for_of_statement(self, it);
        self.cx.scopes.pop_if("");
        self.exit_loop();
    }

    fn visit_while_statement(&mut self, it: &WhileStatement<'a>) {
        self.enter_loop(it.span, &it.body, None);
        walk::walk_while_statement(self, it);
        self.exit_loop();
    }

    fn visit_do_while_statement(&mut self, it: &DoWhileStatement<'a>) {
        self.enter_loop(it.span, &it.body, None);
        walk::walk_do_while_statement(self, it);
        self.exit_loop();
    }

    fn visit_if_statement(&mut self, it: &IfStatement<'a>) {
        self.complexity.enter_if(it);
        walk::walk_if_statement(self, it);
        self.complexity.exit_if(it);
    }

    fn visit_switch_statement(&mut self, it: &SwitchStatement<'a>) {
        let cases = match (it.cases.first(), it.cases.last()) {
            (Some(first), Some(last)) => Span::new(first.span.start, last.span.end),
            _ => NOTHING,
        };
        self.complexity.enter_switch(it.span.start, cases);
        self.visit_expression(&it.discriminant);
        let has_scope = it.cases.iter().any(|case| declares_in_block(&case.consequent));
        if has_scope {
            self.cx.scopes.push_block(self.cx.line_range(it.span));
        }
        self.visit_switch_cases(&it.cases);
        if has_scope {
            self.cx.scopes.pop();
        }
        self.complexity.exit_switch();
    }

    fn visit_switch_case(&mut self, it: &SwitchCase<'a>) {
        if it.test.is_some() {
            self.complexity.enter_case();
        }
        walk::walk_switch_case(self, it);
    }

    fn visit_break_statement(&mut self, it: &BreakStatement<'a>) {
        if it.label.is_some() {
            self.complexity.labelled_jump();
        }
    }

    fn visit_continue_statement(&mut self, it: &ContinueStatement<'a>) {
        if it.label.is_some() {
            self.complexity.labelled_jump();
        }
    }

    fn visit_return_statement(&mut self, it: &ReturnStatement<'a>) {
        let it = self.alloc(it);
        self.results.returns(it.argument.as_ref());
        walk::walk_return_statement(self, it);
    }

    fn visit_try_statement(&mut self, it: &TryStatement<'a>) {
        let it = self.alloc(it);
        self.behavior.enter_try(&mut self.cx, it);
        walk::walk_try_statement(self, it);
        self.behavior.exit_try();
    }

    fn visit_catch_clause(&mut self, it: &CatchClause<'a>) {
        let it = self.alloc(it);
        let lines = self.cx.line_range(it.span);
        self.cx.scopes.push(ScopeKind::Catch, "", lines);
        if let Some(param) = &it.param {
            self.results.declare_error(param);
            self.cx.push_catch_param(param);
        }
        self.complexity.enter_nested(it.span.start, [it.body.span, NOTHING]);
        if let Some(param) = &it.param {
            self.visit_catch_parameter(param);
        }
        // Not as a block of its own: it can't declare the name of the parameter again.
        self.visit_statements(&it.body.body);
        self.cx.scopes.pop_if("");
        self.complexity.exit_nested();
    }

    fn visit_throw_statement(&mut self, it: &ThrowStatement<'a>) {
        self.cx.mark_throw(it);
        walk::walk_throw_statement(self, it);
    }

    fn visit_debugger_statement(&mut self, it: &DebuggerStatement) {
        self.cx.mark_debugger(it);
    }

    // Modules

    fn visit_import_attribute(&mut self, _: &ImportAttribute<'a>) {}

    fn visit_import_specifier(&mut self, it: &ImportSpecifier<'a>) {
        self.references.import_specifier(it);
        walk::walk_import_specifier(self, it);
    }

    fn visit_export_declaration(&mut self, it: &ExportDeclaration<'a>) {
        self.symbols.modules.note_export(declaration_address(&it.declaration));
        walk::walk_export_declaration(self, it);
    }

    fn visit_export_named_declaration(&mut self, it: &ExportNamedDeclaration<'a>) {
        for specifier in &it.specifiers {
            self.references.export_specifier(specifier, false);
        }
        walk::walk_export_named_declaration(self, it);
    }

    fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
        for specifier in &it.specifiers {
            self.references.export_specifier(specifier, true);
        }
        walk::walk_export_from_declaration(self, it);
    }

    fn visit_export_specifier(&mut self, it: &ExportSpecifier<'a>) {
        let it = self.alloc(it);
        self.references.exported_name(&self.cx, it);
        walk::walk_export_specifier(self, it);
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        self.references.exported_module(it.exported.as_ref());
        walk::walk_export_all_declaration(self, it);
    }

    fn visit_ts_import_equals_declaration(&mut self, it: &TSImportEqualsDeclaration<'a>) {
        let it = self.alloc(it);
        Requires::import_equals(&mut self.cx, it);
        walk::walk_ts_import_equals_declaration(self, it);
    }

    fn visit_ts_namespace_export_declaration(&mut self, _: &TSNamespaceExportDeclaration<'a>) {}

    fn visit_ts_external_module_declaration(&mut self, it: &TSExternalModuleDeclaration<'a>) {
        let it = self.alloc(it);
        self.symbols.modules.enter_external(&mut self.cx, it);
        if let Some(body) = &it.body {
            self.visit_ts_module_block(body);
        }
        self.symbols.modules.exit(&mut self.cx);
    }

    fn visit_ts_namespace_declaration(&mut self, it: &TSNamespaceDeclaration<'a>) {
        let it = self.alloc(it);
        let body = self.symbols.modules.enter_namespace(&mut self.cx, it);
        self.visit_ts_module_block(body);
        self.symbols.modules.exit(&mut self.cx);
    }

    fn visit_ts_global_declaration(&mut self, it: &TSGlobalDeclaration<'a>) {
        let it = self.alloc(it);
        self.symbols.modules.enter_global(&mut self.cx, it);
        self.visit_ts_module_block(&it.body);
        self.symbols.modules.exit(&mut self.cx);
    }

    // Types

    fn visit_ts_type_alias_declaration(&mut self, it: &TSTypeAliasDeclaration<'a>) {
        let it = self.alloc(it);
        let name = it.id.name.as_str();
        self.symbols.type_alias(&mut self.cx, it);
        self.results.declare_name(Some(name));
        let lines = self.cx.line_range(it.span);
        self.cx.scopes.push(ScopeKind::TypeAlias, name, lines);
        self.cx.push_type_params(it.type_parameters.as_deref(), Some(name));
        self.references.no_read(it.id.span.start);
        walk::walk_ts_type_alias_declaration(self, it);
        self.cx.scopes.pop_if(name);
    }

    fn visit_ts_interface_declaration(&mut self, it: &TSInterfaceDeclaration<'a>) {
        let it = self.alloc(it);
        let name = it.id.name.as_str();
        let symbol = self.symbols.interface(&mut self.cx, it);
        self.results.declare_name(Some(name));
        let lines = self.cx.line_range(it.span);
        self.cx.scopes.push(ScopeKind::Interface, name, lines);
        self.cx.push_type_params(it.type_parameters.as_deref(), Some(name));
        self.references.no_read(it.id.span.start);
        if let Some(parameters) = &it.type_parameters {
            self.visit_ts_type_parameter_declaration(parameters);
        }
        self.visit_ts_interface_heritages(&it.extends);
        if let Some(symbol) = symbol {
            Symbols::interface_body(&mut self.cx, it, symbol);
        }
        self.visit_ts_interface_body(&it.body);
        self.cx.scopes.pop_if(name);
    }

    fn visit_ts_enum_declaration(&mut self, it: &TSEnumDeclaration<'a>) {
        let it = self.alloc(it);
        self.symbols.enumeration(&mut self.cx, it);
        self.results.declare_name(Some(it.id.name.as_str()));
        self.references.unindexed.enter_enum(&self.cx, it);
        self.references.no_read(it.id.span.start);
        walk::walk_ts_enum_declaration(self, it);
        self.references.unindexed.exit();
    }

    fn visit_ts_interface_heritage(&mut self, it: &TSInterfaceHeritage<'a>) {
        let it = self.alloc(it);
        self.references.type_heritage(&it.type_name);
        self.heritage_name(&it.type_name);
        if let Some(given) = &it.type_arguments {
            self.visit_ts_type_parameter_instantiation(given);
        }
    }

    fn visit_ts_class_implements(&mut self, it: &TSClassImplements<'a>) {
        let it = self.alloc(it);
        self.references.type_heritage(&it.expression);
        self.heritage_name(&it.expression);
        if let Some(given) = &it.type_arguments {
            self.visit_ts_type_parameter_instantiation(given);
        }
    }

    fn visit_ts_type_reference(&mut self, it: &TSTypeReference<'a>) {
        // `as const` names no type, and nothing else can have this name.
        if type_identifier(&it.type_name) == Some("const") {
            return;
        }
        self.references.type_reference(&mut self.cx, it);
        walk::walk_ts_type_reference(self, it);
    }

    fn visit_ts_qualified_name(&mut self, it: &TSQualifiedName<'a>) {
        let left = match &it.left {
            TSTypeName::IdentifierReference(left) => Some((left.name.as_str(), left.span)),
            _ => None,
        };
        let right = (it.right.name.as_str(), it.right.span);
        self.references.qualified_name(&mut self.cx, left, right);
        walk::walk_ts_qualified_name(self, it);
    }

    fn visit_ts_import_type_qualified_name(&mut self, it: &TSImportTypeQualifiedName<'a>) {
        let left = match &it.left {
            TSImportTypeQualifier::Identifier(left) => Some((left.name.as_str(), left.span)),
            TSImportTypeQualifier::QualifiedName(_) => None,
        };
        let right = (it.right.name.as_str(), it.right.span);
        self.references.qualified_name(&mut self.cx, left, right);
        walk::walk_ts_import_type_qualified_name(self, it);
    }

    fn visit_ts_type_query(&mut self, it: &TSTypeQuery<'a>) {
        self.references.type_query(&self.cx, it);
        walk::walk_ts_type_query(self, it);
    }

    fn visit_ts_import_type(&mut self, it: &TSImportType<'a>) {
        let it = self.alloc(it);
        self.references.import_type(it);
        self.imports.import_type(&mut self.cx, it);
        walk::walk_ts_import_type(self, it);
    }

    fn visit_ts_indexed_access_type(&mut self, it: &TSIndexedAccessType<'a>) {
        let it = self.alloc(it);
        self.imports.indexed_type(&self.cx, it);
        walk::walk_ts_indexed_access_type(self, it);
    }

    fn visit_ts_type_parameter(&mut self, it: &TSTypeParameter<'a>) {
        self.references.no_read(it.name.span.start);
        walk::walk_ts_type_parameter(self, it);
    }

    fn visit_ts_named_tuple_member(&mut self, it: &TSNamedTupleMember<'a>) {
        self.visit_ts_tuple_element(&it.element_type);
    }

    fn visit_ts_mapped_type(&mut self, it: &TSMappedType<'a>) {
        self.references.unindexed.enter(self.cx.scopes.lookup_id());
        self.references.unindexed.add(it.key.name.as_str(), Space::Type);
        self.references.no_read(it.key.span.start);
        walk::walk_ts_mapped_type(self, it);
        self.references.unindexed.exit();
    }

    fn visit_ts_conditional_type(&mut self, it: &TSConditionalType<'a>) {
        self.references.unindexed.enter_conditional(self.cx.scopes.lookup_id());
        walk::walk_ts_conditional_type(self, it);
        self.references.unindexed.exit_conditional();
    }

    fn visit_ts_infer_type(&mut self, it: &TSInferType<'a>) {
        self.references.unindexed.infer(it.type_parameter.name.name.as_str());
        walk::walk_ts_infer_type(self, it);
    }

    fn visit_ts_property_signature(&mut self, it: &TSPropertySignature<'a>) {
        self.references.key(&it.key, it.computed);
        walk::walk_ts_property_signature(self, it);
    }

    fn visit_ts_method_signature(&mut self, it: &TSMethodSignature<'a>) {
        let it = self.alloc(it);
        self.enter_signature(it.type_parameters.as_deref(), it.this_param.as_deref(), &it.params);
        self.references.key(&it.key, it.computed);
        walk::walk_ts_method_signature(self, it);
        self.references.unindexed.exit();
    }

    fn visit_ts_call_signature_declaration(&mut self, it: &TSCallSignatureDeclaration<'a>) {
        let it = self.alloc(it);
        self.enter_signature(it.type_parameters.as_deref(), it.this_param.as_deref(), &it.params);
        walk::walk_ts_call_signature_declaration(self, it);
        self.references.unindexed.exit();
    }

    fn visit_ts_construct_signature_declaration(
        &mut self,
        it: &TSConstructSignatureDeclaration<'a>,
    ) {
        let it = self.alloc(it);
        self.enter_signature(it.type_parameters.as_deref(), None, &it.params);
        walk::walk_ts_construct_signature_declaration(self, it);
        self.references.unindexed.exit();
    }

    fn visit_ts_function_type(&mut self, it: &TSFunctionType<'a>) {
        let it = self.alloc(it);
        self.enter_signature(it.type_parameters.as_deref(), it.this_param.as_deref(), &it.params);
        walk::walk_ts_function_type(self, it);
        self.references.unindexed.exit();
    }

    fn visit_ts_constructor_type(&mut self, it: &TSConstructorType<'a>) {
        let it = self.alloc(it);
        self.enter_signature(it.type_parameters.as_deref(), None, &it.params);
        walk::walk_ts_constructor_type(self, it);
        self.references.unindexed.exit();
    }

    fn visit_ts_index_signature(&mut self, it: &TSIndexSignature<'a>) {
        self.references.unindexed.enter(self.cx.scopes.lookup_id());
        self.references.unindexed.add(it.parameter.name.as_str(), Space::Value);
        walk::walk_ts_index_signature(self, it);
        self.references.unindexed.exit();
    }

    // JSX

    fn visit_jsx_element(&mut self, it: &JSXElement<'a>) {
        let it = self.alloc(it);
        self.components.note_jsx();
        self.jsx.enter_element(&mut self.cx, it);
        walk::walk_jsx_element(self, it);
        self.jsx.exit();
    }

    fn visit_jsx_fragment(&mut self, it: &JSXFragment<'a>) {
        let it = self.alloc(it);
        self.components.note_jsx();
        self.jsx.enter_fragment(&mut self.cx, it);
        walk::walk_jsx_fragment(self, it);
        self.jsx.exit();
    }

    fn visit_jsx_opening_element(&mut self, it: &JSXOpeningElement<'a>) {
        self.references.jsx_opening(it);
        walk::walk_jsx_opening_element(self, it);
    }

    fn visit_jsx_closing_element(&mut self, it: &JSXClosingElement<'a>) {
        self.references.jsx_tag(&it.name);
        walk::walk_jsx_closing_element(self, it);
    }

    fn visit_jsx_element_name(&mut self, it: &JSXElementName<'a>) {
        match it {
            JSXElementName::IdentifierReference(name) => {
                self.references.jsx_name(&mut self.cx, name.name.as_str(), name.span);
            }
            JSXElementName::ThisExpression(name) => {
                self.references.jsx_name(&mut self.cx, "this", name.span);
            }
            _ => walk::walk_jsx_element_name(self, it),
        }
    }

    fn visit_jsx_member_expression(&mut self, it: &JSXMemberExpression<'a>) {
        self.references.jsx_member(&mut self.cx, it);
        self.visit_jsx_member_expression_object(&it.object);
    }

    fn visit_jsx_member_expression_object(&mut self, it: &JSXMemberExpressionObject<'a>) {
        match it {
            JSXMemberExpressionObject::IdentifierReference(name) => {
                self.references.jsx_name(&mut self.cx, name.name.as_str(), name.span);
            }
            JSXMemberExpressionObject::ThisExpression(name) => {
                self.references.jsx_name(&mut self.cx, "this", name.span);
            }
            JSXMemberExpressionObject::MemberExpression(member) => {
                self.visit_jsx_member_expression(member);
            }
        }
    }

    fn visit_jsx_identifier(&mut self, it: &JSXIdentifier<'a>) {
        self.references.jsx_name(&mut self.cx, it.name.as_str(), it.span);
    }
}

/// Whether a name ends with the block. A `var` doesn't.
fn declares_in_block(body: &[Statement<'_>]) -> bool {
    body.iter().any(|statement| match statement {
        Statement::VariableDeclaration(it) => it.kind != VariableDeclarationKind::Var,
        Statement::FunctionDeclaration(_)
        | Statement::ClassDeclaration(_)
        | Statement::TSTypeAliasDeclaration(_)
        | Statement::TSInterfaceDeclaration(_)
        | Statement::TSEnumDeclaration(_) => true,
        _ => false,
    })
}

fn declaration_address(declaration: &Declaration<'_>) -> Address {
    match declaration {
        Declaration::VariableDeclaration(it) => it.unstable_address(),
        Declaration::FunctionDeclaration(it) => it.unstable_address(),
        Declaration::ClassDeclaration(it) => it.unstable_address(),
        Declaration::TSTypeAliasDeclaration(it) => it.unstable_address(),
        Declaration::TSInterfaceDeclaration(it) => it.unstable_address(),
        Declaration::TSEnumDeclaration(it) => it.unstable_address(),
        Declaration::TSExternalModuleDeclaration(it) => it.unstable_address(),
        Declaration::TSNamespaceDeclaration(it) => it.unstable_address(),
        Declaration::TSGlobalDeclaration(it) => it.unstable_address(),
        Declaration::TSImportEqualsDeclaration(it) => it.unstable_address(),
    }
}
