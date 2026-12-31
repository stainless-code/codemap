//! Every place where a name is used, and how.

use oxc::allocator::{Address, UnstableAddress};
use oxc::ast::ast::{
    Argument, AssignmentExpression, AssignmentTarget, AssignmentTargetMaybeDefault,
    AssignmentTargetProperty, BindingPattern, BindingProperty, CallExpression, ChainElement,
    ExportSpecifier, Expression, ForStatementLeft, ImportSpecifier, JSXAttributeItem,
    JSXAttributeName, JSXElementName, JSXMemberExpression, JSXOpeningElement, MemberExpression,
    ModuleExportName, ObjectPattern, ObjectPropertyKind, PropertyKey, SimpleAssignmentTarget,
    SpreadElement, TSImportType, TSImportTypeQualifier, TSQualifiedName, TSType, TSTypeName,
    TSTypeQuery, TSTypeQueryExprName, TSTypeReference, UnaryExpression, UnaryOperator,
    VariableDeclarator,
};
use oxc::span::{GetSpan, Span};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::ast::{dotted_name, identifier, unwrap_types};
use crate::context::Context;
use crate::jsx::starts_lowercase;
use crate::rows::{ReferenceKind, ReferenceRow, SpecifierKind};
use crate::unindexed::{Space, UnindexedNames};

/// What is known about the name that starts at a byte of the source.
type Marks = u16;

const IS_WRITTEN: Marks = 1;
/// It is no read: a key, a label, the name of a declaration.
const IS_NO_READ: Marks = 1 << 1;
const IS_TYPE: Marks = 1 << 2;
const IS_VALUE: Marks = 1 << 3;
const IS_SHORTHAND: Marks = 1 << 4;
const IS_OF_OTHER_MODULE: Marks = 1 << 5;
const IS_QUALIFIER: Marks = 1 << 6;
const IS_NO_COMPONENT: Marks = 1 << 7;
const HAS_READ: Marks = 1 << 8;
const HAS_WRITE: Marks = 1 << 9;
const HAS_TAKEN_MEMBERS: Marks = 1 << 10;

pub(crate) struct References<'a> {
    marks: Vec<Marks>,
    pub unindexed: UnindexedNames<'a>,
    /// Names from outside of this scope aren't seen, except those of tags.
    hidden_outside_of: Option<u32>,
    /// The names of `import * as api`.
    module_objects: Vec<&'a str>,
    /// Which members a use of a whole object takes, as JSON, by its start.
    taken_members: FxHashMap<u32, &'a str>,
    taken_patterns: FxHashSet<Address>,
    /// Variables that hold what their own mock loads, with the end of the mock.
    mock_variables: FxHashMap<&'a str, u32>,
}

/// A place where a name stands, before it is known what it means.
#[derive(Clone, Copy)]
struct Use<'a> {
    name: &'a str,
    span: Span,
    kind: ReferenceKind,
    is_write: bool,
    is_optional_member: bool,
    /// The name goes on behind `span` with a type or a `?`.
    is_followed: bool,
}

impl<'a> Use<'a> {
    const fn of(name: &'a str, span: Span, kind: ReferenceKind) -> Self {
        Self { name, span, kind, is_write: false, is_optional_member: false, is_followed: false }
    }
}

impl<'a> References<'a> {
    pub(crate) fn new(cx: &Context<'a>) -> Self {
        let modules = cx.rows.import_specifiers.iter();
        Self {
            marks: vec![0; cx.source.len() + 1],
            unindexed: UnindexedNames::default(),
            hidden_outside_of: None,
            module_objects: modules
                .filter(|specifier| specifier.kind == SpecifierKind::Namespace)
                .map(|specifier| specifier.local_name)
                .collect(),
            taken_members: FxHashMap::default(),
            taken_patterns: FxHashSet::default(),
            mock_variables: FxHashMap::default(),
        }
    }

    fn mark(&mut self, start: u32, marks: Marks) {
        self.marks[start as usize] |= marks;
    }

    fn has(&self, start: u32, marks: Marks) -> bool {
        self.marks[start as usize] & marks != 0
    }

    fn push(&mut self, cx: &mut Context<'a>, found: Use<'a>) {
        let Use { name, span, kind, is_write, is_optional_member, is_followed } = found;
        let has_one = if is_write { HAS_WRITE } else { HAS_READ };
        if self.has(span.start, has_one) {
            return;
        }
        self.mark(span.start, has_one);
        let (start, column_end) = cx.name_columns(name, span, is_followed);
        let scope_local_id = cx.scopes.lookup_id();
        let space = if kind == ReferenceKind::Type { Space::Type } else { Space::Value };
        let unindexed_scope_local_id = if self.has(span.start, IS_OF_OTHER_MODULE) {
            Some(scope_local_id)
        } else {
            let hidden = self.hidden_outside_of.filter(|_| kind != ReferenceKind::Jsx);
            self.unindexed.scope_of(name, space).or(hidden)
        };
        let taken_members = if self.has(span.start, HAS_TAKEN_MEMBERS) {
            self.taken_members.get(&span.start).copied()
        } else {
            None
        };
        cx.rows.references.push(ReferenceRow {
            name,
            line_start: start.line,
            column_start: start.column,
            column_end,
            kind,
            scope_local_id,
            is_write,
            is_optional_member,
            is_shorthand: self.has(span.start, IS_SHORTHAND),
            unindexed_scope_local_id,
            is_qualifier: self.has(span.start, IS_QUALIFIER),
            taken_members,
        });
    }

    pub(crate) fn identifier(
        &mut self,
        cx: &mut Context<'a>,
        name: &'a str,
        span: Span,
        is_followed: bool,
    ) {
        if name.is_empty() {
            return;
        }
        let marks = self.marks[span.start as usize];
        let found = Use { is_followed, ..Use::of(name, span, ReferenceKind::Value) };
        if marks & IS_NO_READ == 0 {
            let is_type = marks & (IS_TYPE | IS_VALUE) == IS_TYPE;
            let kind = if is_type { ReferenceKind::Type } else { ReferenceKind::Value };
            self.push(cx, Use { kind, ..found });
        }
        if marks & IS_WRITTEN != 0 {
            self.push(cx, Use { is_write: true, ..found });
        }
    }

    pub(crate) fn hide_all(&mut self, outside_of: u32) {
        self.hidden_outside_of = Some(outside_of);
    }

    pub(crate) fn show_all(&mut self) {
        self.hidden_outside_of = None;
    }

    /// It is read too.
    pub(crate) fn written(&mut self, cx: &Context<'a>, node: &'a Expression<'a>) {
        self.write_expression(cx, node, false);
    }

    pub(crate) fn no_read(&mut self, start: u32) {
        self.mark(start, IS_NO_READ);
    }

    fn write(&mut self, start: u32, is_no_read: bool) {
        self.mark(start, if is_no_read { IS_WRITTEN | IS_NO_READ } else { IS_WRITTEN });
    }

    fn take(&mut self, cx: &Context<'a>, start: u32, members: &[&str]) {
        let members = match members {
            [] => "[]",
            _ => cx.keep(&serde_json::to_string(members).expect("only strings")),
        };
        self.mark(start, HAS_TAKEN_MEMBERS);
        self.taken_members.insert(start, members);
    }

    /// Only looks whether the object has something.
    pub(crate) fn take_nothing(&mut self, cx: &Context<'a>, object: &Expression<'a>) {
        if let Expression::Identifier(object) = object {
            self.take_nothing_of(cx, object.name.as_str(), object.span.start);
        }
    }

    fn take_nothing_of(&mut self, cx: &Context<'a>, name: &str, start: u32) {
        if !self.module_objects.contains(&name) {
            self.take(cx, start, &[]);
        }
    }

    pub(crate) fn assignment(&mut self, cx: &Context<'a>, node: &'a AssignmentExpression<'a>) {
        self.write_target(cx, &node.left, node.operator.is_assign());
    }

    fn write_target(&mut self, cx: &Context<'a>, target: &'a AssignmentTarget<'a>, only: bool) {
        match target {
            AssignmentTarget::ArrayAssignmentTarget(array) => {
                for element in array.elements.iter().flatten() {
                    self.write_with_default(cx, element, only);
                }
                if let Some(rest) = &array.rest {
                    self.write_target(cx, &rest.target, only);
                }
            }
            AssignmentTarget::ObjectAssignmentTarget(object) => {
                for property in &object.properties {
                    match property {
                        AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(property) => {
                            self.write(property.binding.span.start, only);
                        }
                        AssignmentTargetProperty::AssignmentTargetPropertyProperty(property) => {
                            self.write_with_default(cx, &property.binding, only);
                        }
                    }
                }
                if let Some(rest) = &object.rest {
                    self.write_target(cx, &rest.target, only);
                }
            }
            _ => {
                if let Some(target) = target.as_simple_assignment_target() {
                    self.write_simple(cx, target, only);
                }
            }
        }
    }

    fn write_with_default(
        &mut self,
        cx: &Context<'a>,
        target: &'a AssignmentTargetMaybeDefault<'a>,
        only: bool,
    ) {
        match target {
            AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(target) => {
                self.write_target(cx, &target.binding, only);
            }
            _ => {
                if let Some(target) = target.as_assignment_target() {
                    self.write_target(cx, target, only);
                }
            }
        }
    }

    pub(crate) fn write_simple(
        &mut self,
        cx: &Context<'a>,
        target: &'a SimpleAssignmentTarget<'a>,
        only: bool,
    ) {
        match target {
            SimpleAssignmentTarget::AssignmentTargetIdentifier(target) => {
                self.write(target.span.start, only);
            }
            SimpleAssignmentTarget::TSAsExpression(target) => {
                self.write_expression(cx, &target.expression, only);
            }
            SimpleAssignmentTarget::TSSatisfiesExpression(target) => {
                self.write_expression(cx, &target.expression, only);
            }
            SimpleAssignmentTarget::TSNonNullExpression(target) => {
                self.write_expression(cx, &target.expression, only);
            }
            SimpleAssignmentTarget::TSTypeAssertion(target) => {
                self.write_expression(cx, &target.expression, only);
            }
            _ => {
                if let Some(member) = target.as_member_expression() {
                    self.write_member(cx, member, only);
                }
            }
        }
    }

    fn write_member(&mut self, cx: &Context<'a>, member: &'a MemberExpression<'a>, only: bool) {
        if let Some((_, span)) = member_key(cx, member) {
            self.write(span.start, only);
        }
    }

    fn write_expression(&mut self, cx: &Context<'a>, node: &'a Expression<'a>, only: bool) {
        match node {
            Expression::TSAsExpression(node) => self.write_expression(cx, &node.expression, only),
            Expression::TSSatisfiesExpression(node) => {
                self.write_expression(cx, &node.expression, only);
            }
            Expression::TSNonNullExpression(node) => {
                self.write_expression(cx, &node.expression, only);
            }
            Expression::TSTypeAssertion(node) => self.write_expression(cx, &node.expression, only),
            Expression::Identifier(identifier) => self.write(identifier.span.start, only),
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::CallExpression(_) => {}
                ChainElement::TSNonNullExpression(node) => {
                    self.write_expression(cx, &node.expression, only);
                }
                member => {
                    if let Some(member) = member.as_member_expression() {
                        self.write_member(cx, member, only);
                    }
                }
            },
            _ => {
                if let Some(member) = node.as_member_expression() {
                    self.write_member(cx, member, only);
                }
            }
        }
    }

    fn write_pattern(&mut self, pattern: &BindingPattern<'a>, only: bool) {
        match pattern {
            BindingPattern::BindingIdentifier(identifier) => {
                self.write(identifier.span.start, only);
            }
            BindingPattern::ObjectPattern(object) => {
                for property in &object.properties {
                    self.write_pattern(&property.value, only);
                }
                if let Some(rest) = &object.rest {
                    self.write_pattern(&rest.argument, only);
                }
            }
            BindingPattern::ArrayPattern(array) => {
                for element in array.elements.iter().flatten() {
                    self.write_pattern(element, only);
                }
                if let Some(rest) = &array.rest {
                    self.write_pattern(&rest.argument, only);
                }
            }
            BindingPattern::AssignmentPattern(with_default) => {
                self.write_pattern(&with_default.left, only);
            }
        }
    }

    pub(crate) fn loop_variable(&mut self, cx: &Context<'a>, left: &'a ForStatementLeft<'a>) {
        if let ForStatementLeft::VariableDeclaration(variables) = left {
            for variable in &variables.declarations {
                self.write_pattern(&variable.id, true);
            }
        } else if let Some(target) = left.as_assignment_target() {
            self.write_target(cx, target, true);
        }
    }

    /// The name on the left of a default value.
    pub(crate) fn default_value(&mut self, left: Span) {
        self.mark(left.start, IS_WRITTEN);
    }

    pub(crate) fn unary(&mut self, cx: &Context<'a>, node: &'a UnaryExpression<'a>) {
        match node.operator {
            UnaryOperator::Delete => self.write_expression(cx, &node.argument, false),
            UnaryOperator::Typeof => self.take_nothing(cx, &node.argument),
            _ => {}
        }
    }

    pub(crate) fn export_specifier(
        &mut self,
        node: &ExportSpecifier<'a>,
        is_from_other_module: bool,
    ) {
        let (local, exported) = (node.local.span().start, node.exported.span().start);
        if is_from_other_module {
            self.mark(local, IS_OF_OTHER_MODULE);
        }
        if is_from_other_module || exported != local {
            self.mark(exported, IS_OF_OTHER_MODULE);
        }
    }

    /// Exporting a whole module takes nothing out of it yet.
    pub(crate) fn exported_name(&mut self, cx: &Context<'a>, node: &'a ExportSpecifier<'a>) {
        let (name, span) = match &node.local {
            ModuleExportName::IdentifierName(name) => (name.name.as_str(), name.span),
            ModuleExportName::IdentifierReference(name) => (name.name.as_str(), name.span),
            ModuleExportName::StringLiteral(_) => return,
        };
        self.take_nothing_of(cx, name, span.start);
    }

    pub(crate) fn import_specifier(&mut self, node: &ImportSpecifier<'a>) {
        let imported = node.imported.span().start;
        if imported != node.local.span.start {
            self.mark(imported, IS_OF_OTHER_MODULE);
        }
    }

    pub(crate) fn exported_module(&mut self, name: Option<&ModuleExportName<'a>>) {
        if let Some(name) = name {
            self.mark(name.span().start, IS_OF_OTHER_MODULE);
        }
    }

    pub(crate) fn variable(&mut self, cx: &Context<'a>, node: &'a VariableDeclarator<'a>) {
        let init = node.init.as_ref();
        if let BindingPattern::BindingIdentifier(id) = &node.id {
            self.mark(id.span.start, IS_NO_READ);
            if init.is_some() {
                self.mark(id.span.start, IS_WRITTEN);
            }
        } else {
            self.write_pattern(&node.id, init.is_some());
        }
        let Some(init) = init else { return };
        match &node.id {
            BindingPattern::BindingIdentifier(id) => {
                let load = cx.test_load_in(init);
                if let Some(mock) = load.and_then(|load| load.own_mock) {
                    self.mock_variables.insert(id.name.as_str(), cx.mocks[mock].end);
                }
            }
            BindingPattern::ObjectPattern(pattern) => {
                let Expression::Identifier(object) = init else { return };
                if let Some(members) = pattern_keys(cx, pattern) {
                    self.take(cx, object.span.start, &members);
                }
                let is_module = self.module_objects.contains(&object.name.as_str());
                if is_module && self.has(object.span.start, HAS_TAKEN_MEMBERS) {
                    self.taken_patterns.insert(pattern.unstable_address());
                }
            }
            _ => {}
        }
    }

    pub(crate) fn call(&mut self, cx: &Context<'a>, node: &'a CallExpression<'a>) {
        let given = node.type_arguments.as_ref().and_then(|given| given.params.first());
        if let Some(object) = object_of_type(given)
            && cx.test_load_of(node, true).is_some()
        {
            self.take(cx, object.start, &[]);
        }
        let mut arguments = arguments_of("spyOn", node);
        if let (Some(Some(object)), Some(Some(key))) = (arguments.next(), arguments.next())
            && let (Expression::Identifier(object), Some(key)) = (object, cx.literal_text(key))
        {
            self.take(cx, object.span.start, &[key]);
        }
        let is_object_keys = node.callee.as_member_expression().is_some_and(|callee| {
            identifier(callee.object()) == Some("Object")
                && member_key(cx, callee).is_some_and(|(name, _)| name == "keys")
        });
        if is_object_keys {
            for argument in node.arguments.iter().filter_map(Argument::as_expression) {
                self.take_nothing(cx, argument);
            }
        }
    }

    pub(crate) fn spread(&mut self, cx: &Context<'a>, node: &'a SpreadElement<'a>) {
        let Expression::Identifier(argument) = &node.argument else { return };
        let end = self.mock_variables.get(argument.name.as_str()).copied().unwrap_or(0);
        if argument.span.start < end {
            self.take(cx, argument.span.start, &[]);
        }
    }

    /// `{ save } as typeof api` or `satisfies Partial<typeof api>`
    pub(crate) fn typed_literal(
        &mut self,
        cx: &Context<'a>,
        expression: &'a Expression<'a>,
        written: &'a TSType<'a>,
    ) {
        if self.module_objects.is_empty() {
            return;
        }
        let Expression::ObjectExpression(literal) = unwrap_types(expression) else { return };
        let Some(object) = object_of_type(Some(written)) else { return };
        let members: Option<Vec<_>> = literal
            .properties
            .iter()
            .map(|property| match property {
                ObjectPropertyKind::ObjectProperty(property) => {
                    cx.key_name(&property.key, property.computed)
                }
                ObjectPropertyKind::SpreadProperty(_) => None,
            })
            .collect();
        if let Some(members) = members {
            self.take(cx, object.start, &members);
        }
    }

    /// Names in patterns are uses of the property, unless the object says so.
    pub(crate) fn object_pattern(&mut self, cx: &mut Context<'a>, node: &'a ObjectPattern<'a>) {
        if self.taken_patterns.contains(&node.unstable_address()) {
            return;
        }
        for BindingProperty { key, shorthand, computed, .. } in &node.properties {
            if !shorthand {
                self.pattern_key(cx, key, *computed);
            }
        }
    }

    pub(crate) fn pattern_key(
        &mut self,
        cx: &mut Context<'a>,
        key: &'a PropertyKey<'a>,
        is_computed: bool,
    ) {
        let found = match key {
            PropertyKey::StaticIdentifier(name) if !is_computed => {
                Some((name.name.as_str(), name.span))
            }
            _ => key.as_expression().and_then(|key| cx.quoted_key(key)),
        };
        if let Some((name, span)) = found {
            self.push(cx, Use::of(name, span, ReferenceKind::Member));
        }
    }

    pub(crate) fn member(&mut self, cx: &mut Context<'a>, node: &'a MemberExpression<'a>) {
        self.take_member(cx, node);
        let Some((name, span)) = member_key(cx, node) else { return };
        let found = Use {
            is_optional_member: node.optional(),
            ..Use::of(name, span, ReferenceKind::Member)
        };
        if !self.has(span.start, IS_NO_READ) {
            self.mark(span.start, IS_NO_READ);
            self.push(cx, found);
        }
        if self.has(span.start, IS_WRITTEN) {
            self.marks[span.start as usize] &= !IS_WRITTEN;
            self.push(cx, Use { is_write: true, ..found });
        }
    }

    /// `(api as Api).save`: the text doesn't show that `save` belongs to `api`.
    fn take_member(&mut self, cx: &Context<'a>, node: &'a MemberExpression<'a>) {
        let object = node.object();
        if object.is_member_expression() {
            return;
        }
        let property = match node {
            MemberExpression::ComputedMemberExpression(node) => node.expression.span().start,
            MemberExpression::StaticMemberExpression(node) => node.property.span.start,
            MemberExpression::PrivateFieldExpression(node) => node.field.span.start,
        };
        let is_computed = matches!(node, MemberExpression::ComputedMemberExpression(_));
        let is_next_to = property == object.span().end + 1;
        if matches!(object, Expression::Identifier(_)) && is_next_to && !is_computed {
            return;
        }
        let mocked = match object {
            Expression::CallExpression(call) => arguments_of("mocked", call).next().flatten(),
            _ => None,
        };
        let object = mocked.unwrap_or_else(|| unwrap_types(object));
        let dot = if node.optional() { 2 } else { 1 };
        if !is_computed && property == object.span().end + dot {
            return;
        }
        let Expression::Identifier(object) = object else { return };
        let name = match node {
            MemberExpression::ComputedMemberExpression(node) => cx.string_text(&node.expression),
            _ => dotted_name(node).map(|(name, ..)| name),
        };
        if let Some(name) = name {
            self.take(cx, object.span.start, &[name]);
        }
    }

    pub(crate) fn property(
        &mut self,
        key: &PropertyKey<'a>,
        is_shorthand: bool,
        is_computed: bool,
    ) {
        if is_shorthand {
            self.shorthand(key.span());
        } else {
            self.key(key, is_computed);
        }
    }

    pub(crate) fn shorthand(&mut self, key: Span) {
        self.mark(key.start, IS_SHORTHAND);
    }

    pub(crate) fn key(&mut self, key: &PropertyKey<'a>, is_computed: bool) {
        if let (PropertyKey::StaticIdentifier(name), false) = (key, is_computed) {
            self.no_read(name.span.start);
        }
    }

    pub(crate) fn jsx_name(&mut self, cx: &mut Context<'a>, name: &'a str, span: Span) {
        if !name.is_empty() && !self.has(span.start, IS_NO_COMPONENT) {
            self.push(cx, Use::of(name, span, ReferenceKind::Jsx));
        }
    }

    pub(crate) fn jsx_opening(&mut self, node: &JSXOpeningElement<'a>) {
        self.jsx_tag(&node.name);
        for item in &node.attributes {
            let JSXAttributeItem::Attribute(attribute) = item else { continue };
            match &attribute.name {
                JSXAttributeName::Identifier(name) => self.mark(name.span.start, IS_NO_COMPONENT),
                JSXAttributeName::NamespacedName(name) => {
                    self.mark(name.namespace.span.start, IS_NO_COMPONENT);
                    self.mark(name.name.span.start, IS_NO_COMPONENT);
                }
            }
        }
    }

    /// `<div>` uses nothing that this project could declare.
    pub(crate) fn jsx_tag(&mut self, name: &JSXElementName<'a>) {
        let is_html = match name {
            JSXElementName::Identifier(name) => starts_lowercase(name.name.as_str()),
            JSXElementName::IdentifierReference(name) => starts_lowercase(name.name.as_str()),
            JSXElementName::ThisExpression(_) => true,
            JSXElementName::NamespacedName(_) | JSXElementName::MemberExpression(_) => false,
        };
        if is_html {
            self.mark(name.span().start, IS_NO_COMPONENT);
        }
    }

    pub(crate) fn jsx_member(&mut self, cx: &mut Context<'a>, node: &JSXMemberExpression<'a>) {
        let property = &node.property;
        self.mark(property.span.start, IS_NO_COMPONENT);
        let name = property.name.as_str();
        self.push(cx, Use::of(name, property.span, ReferenceKind::Member));
    }

    /// The names behind `extends` of an interface and `implements` are types.
    pub(crate) fn type_heritage(&mut self, name: &TSTypeName<'a>) {
        let (root, is_qualified) = root_of(name);
        if let Some(root) = root {
            self.mark(root.start, if is_qualified { IS_TYPE | IS_QUALIFIER } else { IS_TYPE });
        }
    }

    /// `a.b` in `implements a.b` is a member expression in ESTree.
    pub(crate) fn heritage_member(&mut self, cx: &mut Context<'a>, node: &TSQualifiedName<'a>) {
        let property = &node.right;
        let name = property.name.as_str();
        if let TSTypeName::IdentifierReference(object) = &node.left
            && property.span.start != object.span.end + 1
        {
            self.take(cx, object.span.start, &[name]);
        }
        if !self.has(property.span.start, IS_NO_READ) {
            self.mark(property.span.start, IS_NO_READ);
            self.push(cx, Use::of(name, property.span, ReferenceKind::Member));
        }
    }

    pub(crate) fn type_query(&mut self, cx: &Context<'a>, node: &TSTypeQuery<'a>) {
        match &node.expr_name {
            TSTypeQueryExprName::TSImportType(import) => {
                if let Some(TSImportTypeQualifier::Identifier(name)) = &import.qualifier {
                    self.look_up_as(name.span.start, IS_VALUE);
                }
            }
            name => {
                let Some(name) = name.as_ts_type_name() else { return };
                if let (Some(root), _) = root_of(name) {
                    self.look_up_as(root.start, IS_VALUE | IS_QUALIFIER);
                }
                if let TSTypeName::IdentifierReference(object) = name {
                    self.take_nothing_of(cx, object.name.as_str(), object.span.start);
                }
            }
        }
    }

    fn look_up_as(&mut self, start: u32, space: Marks) {
        self.marks[start as usize] &= !(IS_TYPE | IS_VALUE);
        self.mark(start, space);
    }

    pub(crate) fn import_type(&mut self, node: &TSImportType<'a>) {
        let Some(qualifier) = &node.qualifier else { return };
        let mut root = qualifier;
        while let TSImportTypeQualifier::QualifiedName(name) = root {
            root = &name.left;
        }
        let start = root.span().start;
        if matches!(qualifier, TSImportTypeQualifier::Identifier(_))
            && !self.has(start, IS_TYPE | IS_VALUE)
        {
            self.mark(start, IS_TYPE);
        }
        self.mark(start, IS_OF_OTHER_MODULE);
    }

    pub(crate) fn type_reference(&mut self, cx: &mut Context<'a>, node: &TSTypeReference<'a>) {
        if let TSTypeName::IdentifierReference(name) = &node.type_name {
            self.push(cx, Use::of(name.name.as_str(), name.span, ReferenceKind::Type));
        }
    }

    /// `Shop.Cart`, with `left` if it is only a name.
    pub(crate) fn qualified_name(
        &mut self,
        cx: &mut Context<'a>,
        left: Option<(&'a str, Span)>,
        right: (&'a str, Span),
    ) {
        if self.has(right.1.start, IS_NO_READ) {
            return;
        }
        if let Some((name, span)) = left {
            self.mark(span.start, IS_NO_READ | IS_QUALIFIER);
            let is_value = self.has(span.start, IS_VALUE);
            let kind = if is_value { ReferenceKind::Value } else { ReferenceKind::Type };
            self.push(cx, Use::of(name, span, kind));
        }
        self.no_read(right.1.start);
        self.push(cx, Use::of(right.0, right.1, ReferenceKind::Member));
    }
}

/// The name in front of all dots, and whether there are dots.
fn root_of(name: &TSTypeName<'_>) -> (Option<Span>, bool) {
    let mut root = name;
    let mut is_qualified = false;
    while let TSTypeName::QualifiedName(qualified) = root {
        root = &qualified.left;
        is_qualified = true;
    }
    match root {
        TSTypeName::IdentifierReference(name) => (Some(name.span), is_qualified),
        _ => (None, is_qualified),
    }
}

/// The name behind the dot or in the brackets. `#name` isn't one.
fn member_key<'a>(cx: &Context<'a>, member: &'a MemberExpression<'a>) -> Option<(&'a str, Span)> {
    match member {
        MemberExpression::ComputedMemberExpression(_) => cx.key_in_brackets(member),
        MemberExpression::StaticMemberExpression(member) => {
            Some((member.property.name.as_str(), member.property.span))
        }
        MemberExpression::PrivateFieldExpression(_) => None,
    }
}

/// The arguments of `spyOn(…)` or `vi.spyOn(…)`. `None` for a spread one.
fn arguments_of<'a>(
    name: &str,
    call: &'a CallExpression<'a>,
) -> impl Iterator<Item = Option<&'a Expression<'a>>> {
    let called = match &call.callee {
        Expression::Identifier(callee) => Some(callee.name.as_str()),
        Expression::StaticMemberExpression(callee) => Some(callee.property.name.as_str()),
        Expression::ComputedMemberExpression(callee) => identifier(&callee.expression),
        _ => None,
    };
    let arguments = if called == Some(name) { &call.arguments[..] } else { &[] };
    arguments.iter().map(Argument::as_expression)
}

/// `api` in `typeof api` and `Partial<typeof api>`.
fn object_of_type(node: Option<&TSType<'_>>) -> Option<Span> {
    match node? {
        TSType::TSTypeQuery(query) => match query.expr_name.as_ts_type_name()? {
            TSTypeName::IdentifierReference(name) => Some(name.span),
            _ => None,
        },
        TSType::TSTypeReference(reference) => match &reference.type_name {
            TSTypeName::IdentifierReference(name) if name.name == "Partial" => {
                object_of_type(reference.type_arguments.as_ref()?.params.first())
            }
            _ => None,
        },
        _ => None,
    }
}

/// The keys of a pattern. `None` if one is computed or takes the rest.
fn pattern_keys<'a>(cx: &Context<'a>, pattern: &'a ObjectPattern<'a>) -> Option<Vec<&'a str>> {
    if pattern.rest.is_some() {
        return None;
    }
    pattern
        .properties
        .iter()
        .map(|property| cx.key_name(&property.key, property.computed))
        .collect()
}
