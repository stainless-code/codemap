//! Uses of the symbol through a module that code holds as an object, for
//! example `(await import("./lib")).fn()`. The index doesn't link them.

use std::collections::BTreeMap;

use codemap_js::oxc::ast::ast::{
    Argument, ArrayExpression, ArrayExpressionElement, AssignmentExpression, AssignmentTarget,
    AssignmentTargetMaybeDefault, AssignmentTargetProperty, BindingIdentifier, BindingPattern,
    BindingProperty, CallExpression, ChainElement, ComputedMemberExpression, Declaration,
    ExportSpecifier, Expression, FormalParameter, FormalParameters, Function, FunctionBody,
    FunctionType, IdentifierReference, ImportDeclarationSpecifier, ImportNamespaceSpecifier,
    JSXElementName, JSXMemberExpression, JSXMemberExpressionObject, MemberExpression,
    ObjectExpression, ObjectProperty, ObjectPropertyKind, Program, PropertyDefinition, PropertyKey,
    Statement, StaticMemberExpression, TSExternalModuleDeclaration, TSImportEqualsDeclaration,
    TSImportType, TSImportTypeQualifier, TSIndexedAccessType, TSLiteral, TSLiteralType,
    TSModuleReference, TSQualifiedName, TSType, TSTypeName, TSTypeQuery, TSTypeQueryExprName,
    VariableDeclarator,
};
use codemap_js::oxc::ast_visit::{Visit, walk};
use codemap_js::oxc::span::GetSpan;
use codemap_js::oxc::syntax::scope::ScopeFlags;
use codemap_js::{Allocator, Source, string, string_text};
use rustc_hash::{FxHashMap, FxHashSet};

use super::exports::Exports;
use super::modules::{Lookup, Module};
use crate::ask::Ask;

/// What the walk through one file asks.
pub(crate) struct Question<'a> {
    pub(crate) old_name: &'a str,
    pub(crate) exports: &'a Exports<'a>,
    pub(crate) lookup: &'a Lookup<'a>,
    /// Names under which some file exports a whole module.
    pub(crate) namespaces: &'a FxHashSet<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Use {
    pub(crate) line: u32,
    pub(crate) column: u32,
    /// `{ fn } = lib` takes it out by its name. Rows only see the variable.
    pub(crate) is_key: bool,
    /// The place names a variable that code like `{ fn } = lib` sets.
    pub(crate) variable: Option<Variable>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Variable {
    pub(crate) scope: u32,
    /// It always comes out of `require("./lib")` or `import("./lib")` itself, as
    /// `{ fn }`, and `./lib` is certain to have the symbol.
    pub(crate) is_certain: bool,
}

pub(crate) fn find_uses(
    question: &Question,
    arena: &Allocator,
    file: &str,
    source: &Source,
) -> Vec<Use> {
    let names = Names::load(question.lookup.ask, file);
    let mut finder = Finder {
        question,
        arena,
        file,
        source,
        names: &names,
        found: BTreeMap::new(),
        imported: FxHashMap::default(),
        local: FxHashMap::default(),
        loaders: FxHashMap::default(),
        taken_out: BTreeMap::new(),
        takes_from_import: false,
        unknown_receivers: Vec::new(),
        has_escaped: false,
        named_in_types: Vec::new(),
        has_type_of_module: false,
        followed: FxHashSet::default(),
    };
    source.walk(|program| {
        finder.bind_imports(program);
        // Twice, because a function may use what is only set below it.
        finder.visit_program(program);
        finder.visit_program(program);
    });
    finder.finish()
}

/// What the index says about the names of a file, by line and column.
struct Names(FxHashMap<(u32, u32), Name>);

struct Name {
    text: String,
    /// Where it is declared, if that is in this file.
    scope: Option<u32>,
    is_imported: bool,
}

impl Names {
    fn load(ask: &Ask, file: &str) -> Self {
        let read = |row: &rusqlite::Row| {
            let name = Name { text: row.get(0)?, scope: row.get(3)?, is_imported: row.get(4)? };
            Ok(((row.get(1)?, row.get(2)?), name))
        };
        let mut names = ask.list(
            r#"SELECT r.name, r.line_start, r.column_start, s.scope_local_id,
                      b.resolution_kind IN ('imported', 're-exported')
               FROM "references" r JOIN bindings b ON b.reference_id = r.id
               LEFT JOIN symbols s ON s.id = b.resolved_symbol_id AND s.file_path = r.file_path
               WHERE r.file_path = ?"#,
            [file],
            read,
        );
        names.extend(ask.list(
            "SELECT name, name_line, name_column_start, scope_local_id, 0
             FROM symbols WHERE file_path = ?",
            [file],
            read,
        ));
        Self(names.into_iter().collect())
    }
}

/// A variable, by the scope that declares it.
type Local = (u32, String);

struct Finder<'q, 'a> {
    question: &'q Question<'q>,
    arena: &'a Allocator,
    file: &'q str,
    source: &'q Source<'a>,
    names: &'q Names,
    /// By their byte, with [`Use::is_key`].
    found: BTreeMap<u32, bool>,
    imported: FxHashMap<&'a str, Module>,
    local: FxHashMap<Local, Module>,
    /// Functions that give back a module.
    loaders: FxHashMap<Local, Module>,
    /// The scopes in which `fn` is a variable with the symbol in it, with
    /// [`Variable::is_certain`].
    taken_out: BTreeMap<u32, bool>,
    takes_from_import: bool,
    /// `x.fn` where nobody knows what `x` is.
    unknown_receivers: Vec<u32>,
    /// A module went somewhere where it can't be followed.
    has_escaped: bool,
    /// `"fn"` as a type, for `Pick<typeof lib, "fn">`.
    named_in_types: Vec<u32>,
    /// `typeof lib` is there, whose names any of those may be.
    has_type_of_module: bool,
    /// Names whose place says what happens to them, such as `L` in `L.fn`.
    followed: FxHashSet<u32>,
}

/// What a pattern such as `{ fn }` takes apart.
struct Origin {
    module: Module,
    /// `require("./lib")` or `import("./lib")` itself, not a variable.
    is_direct: bool,
}

/// A name in the code, with its byte.
type Word<'a> = (&'a str, u32);

const fn is_loader(name: &str) -> bool {
    matches!(
        name.as_bytes(),
        b"require" | b"requireActual" | b"importActual" | b"requireMock" | b"importMock"
    )
}

impl<'a> Finder<'_, 'a> {
    fn finish(mut self) -> Vec<Use> {
        // `[L].map((lib) => lib.fn())`
        if self.has_escaped {
            for start in &self.unknown_receivers {
                self.found.entry(*start).or_insert(false);
            }
        }
        if self.has_type_of_module {
            for start in &self.named_in_types {
                self.found.entry(*start).or_insert(false);
            }
        }
        let old_name = self.question.old_name;
        for (place, name) in self.names.0.iter().filter(|(_, name)| name.text == old_name) {
            let is_meant = match name.scope {
                Some(scope) => self.taken_out.contains_key(&scope),
                None => self.takes_from_import && name.is_imported,
            };
            if is_meant
                && let Some(start) = self.source.lines.offset(self.source.text, place.0, place.1)
            {
                self.found.entry(start).or_insert(false);
            }
        }
        let place = |(start, is_key)| {
            let place = self.source.lines.position(start);
            let name = self.names.0.get(&(place.line, place.column));
            let scope = name.filter(|name| name.text == old_name).and_then(|name| name.scope);
            let variable = scope.and_then(|scope| {
                let is_certain = *self.taken_out.get(&scope)?;
                Some(Variable { scope, is_certain })
            });
            Use { line: place.line, column: place.column, is_key, variable }
        };
        self.found.into_iter().map(place).collect()
    }

    fn name_at(&self, start: u32) -> Option<&Name> {
        let place = self.source.lines.position(start);
        self.names.0.get(&(place.line, place.column))
    }

    fn local_at(&self, start: u32) -> Option<Local> {
        let name = self.name_at(start)?;
        Some((name.scope?, name.text.clone()))
    }

    fn resolve(&self, specifier: &str) -> Option<Module> {
        self.question.lookup.resolve(self.file, specifier)
    }

    /// The module behind a member, if that is one.
    fn member(&self, of: &Module, name: &str) -> Option<Module> {
        let file = of.file.as_ref();
        if let Some(target) = file.and_then(|file| self.question.exports.namespace(file, name)) {
            return Some(Module { file: Some(target), package: None });
        }
        let is_uncertain = of.file.is_none() || of.package.is_some();
        (is_uncertain && self.question.namespaces.contains(name)).then(|| of.clone())
    }

    fn report(&mut self, of: Option<&Module>, start: u32) {
        if of.is_some_and(|of| self.question.exports.offers(of)) {
            self.found.entry(start).or_insert(false);
        }
    }

    fn read(&mut self, of: &Module, (name, start): Word) -> Option<Module> {
        if name == self.question.old_name {
            self.report(Some(of), start);
        }
        self.member(of, name)
    }

    fn value_of(&self, (name, start): Word) -> Option<Module> {
        match self.local_at(start) {
            Some(local) => self.local.get(&local).cloned(),
            None if self.name_at(start).is_some() => self.imported.get(name).cloned(),
            None => None,
        }
    }

    fn evaluate(&self, node: &Expression<'a>) -> Option<Module> {
        match node {
            Expression::AwaitExpression(node) => self.evaluate(&node.argument),
            Expression::TSAsExpression(node) => self.evaluate(&node.expression),
            Expression::TSNonNullExpression(node) => self.evaluate(&node.expression),
            Expression::TSSatisfiesExpression(node) => self.evaluate(&node.expression),
            Expression::TSTypeAssertion(node) => self.evaluate(&node.expression),
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::CallExpression(call) => self.evaluate_call(call),
                ChainElement::TSNonNullExpression(node) => self.evaluate(&node.expression),
                member => self.evaluate_member(member.as_member_expression()?),
            },
            Expression::Identifier(name) => self.value_of(word_of(name)),
            Expression::ImportExpression(import) => {
                self.resolve(string_text(self.arena, &import.source)?)
            }
            Expression::ArrayExpression(array) => {
                let mut items = array.elements.iter().rev();
                self.evaluate(items.find(|item| !item.is_elision())?.as_expression()?)
            }
            Expression::CallExpression(call) => self.evaluate_call(call),
            node => self.evaluate_member(node.as_member_expression()?),
        }
    }

    fn evaluate_member(&self, member: &MemberExpression<'a>) -> Option<Module> {
        let name = match member {
            MemberExpression::StaticMemberExpression(member) => member.property.name.as_str(),
            MemberExpression::ComputedMemberExpression(member) => {
                string_text(self.arena, &member.expression)?
            }
            MemberExpression::PrivateFieldExpression(_) => return None,
        };
        self.member(&self.evaluate(member.object())?, name)
    }

    /// `require("./lib")`, a function that loads it, or one that only wraps it.
    fn evaluate_call(&self, call: &CallExpression<'a>) -> Option<Module> {
        let first = call.arguments.first().and_then(Argument::as_expression);
        let given = || self.resolve(string_text(self.arena, first?)?);
        let types = call.type_arguments.as_ref().and_then(|types| types.params.first());
        let last = call.arguments.last().and_then(Argument::as_expression);
        self.loader_of(&call.callee)
            .cloned()
            .or_else(|| if is_loader(self.called_name(call)) { given() } else { None })
            .or_else(|| self.evaluate_type(types?))
            .or_else(|| self.evaluate(last?))
    }

    fn origin(&self, node: &Expression<'a>) -> Option<Origin> {
        Some(Origin { module: self.evaluate(node)?, is_direct: self.is_direct(node) })
    }

    fn is_direct(&self, node: &Expression<'a>) -> bool {
        match node {
            Expression::AwaitExpression(node) => self.is_direct(&node.argument),
            Expression::TSAsExpression(node) => self.is_direct(&node.expression),
            Expression::TSNonNullExpression(node) => self.is_direct(&node.expression),
            Expression::TSSatisfiesExpression(node) => self.is_direct(&node.expression),
            Expression::TSTypeAssertion(node) => self.is_direct(&node.expression),
            Expression::ImportExpression(_) => true,
            Expression::CallExpression(call) => {
                let path = call.arguments.first().and_then(Argument::as_expression);
                matches!(self.called_name(call), "require" | "requireActual" | "importActual")
                    && self.loader_of(&call.callee).is_none()
                    && path.is_some_and(|path| string_text(self.arena, path).is_some())
            }
            _ => false,
        }
    }

    fn loader_of(&self, callee: &Expression<'a>) -> Option<&Module> {
        let Expression::Identifier(name) = callee else { return None };
        self.loaders.get(&self.local_at(name.span.start)?)
    }

    /// `mock` for `mock()` and `vi.mock()`.
    fn called_name(&self, call: &CallExpression<'a>) -> &'a str {
        match &call.callee {
            Expression::Identifier(name) => name.name.as_str(),
            Expression::StaticMemberExpression(member) => member.property.name.as_str(),
            Expression::ComputedMemberExpression(member) => {
                string_text(self.arena, &member.expression).unwrap_or_default()
            }
            _ => "",
        }
    }

    fn evaluate_type(&self, node: &TSType<'a>) -> Option<Module> {
        match node {
            TSType::TSImportType(import) => self.evaluate_import_type(import),
            TSType::TSTypeQuery(query) => match &query.expr_name {
                TSTypeQueryExprName::TSImportType(import) => self.evaluate_import_type(import),
                name => self.evaluate_name(name.as_ts_type_name()?),
            },
            TSType::TSParenthesizedType(node) => self.evaluate_type(&node.type_annotation),
            _ => None,
        }
    }

    fn evaluate_import_type(&self, import: &TSImportType<'a>) -> Option<Module> {
        let is_whole = import.qualifier.is_none();
        if is_whole { self.resolve(string(self.arena, import.source.value)) } else { None }
    }

    fn evaluate_name(&self, name: &TSTypeName<'a>) -> Option<Module> {
        match name {
            TSTypeName::IdentifierReference(name) => self.value_of(word_of(name)),
            TSTypeName::QualifiedName(name) => {
                self.member(&self.evaluate_name(&name.left)?, name.right.name.as_str())
            }
            TSTypeName::ThisExpression(_) => None,
        }
    }

    fn evaluate_tag(&self, object: &JSXMemberExpressionObject<'a>) -> Option<Module> {
        match object {
            JSXMemberExpressionObject::IdentifierReference(name) => self.value_of(word_of(name)),
            JSXMemberExpressionObject::MemberExpression(member) => {
                self.member(&self.evaluate_tag(&member.object)?, member.property.name.as_str())
            }
            JSXMemberExpressionObject::ThisExpression(_) => None,
        }
    }

    /// `{ users }` and `[L]`: from here on the module can't be followed.
    fn report_stored(&mut self, value: &Expression<'a>) {
        let start = match value {
            Expression::AwaitExpression(node) => return self.report_stored(&node.argument),
            Expression::TSAsExpression(node) => return self.report_stored(&node.expression),
            Expression::TSNonNullExpression(node) => return self.report_stored(&node.expression),
            Expression::TSSatisfiesExpression(node) => return self.report_stored(&node.expression),
            Expression::TSTypeAssertion(node) => return self.report_stored(&node.expression),
            Expression::ArrayExpression(_) => return,
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::TSNonNullExpression(node) => {
                    return self.report_stored(&node.expression);
                }
                ChainElement::CallExpression(call) if !self.loads(call) => return,
                _ => chain.span.start,
            },
            Expression::CallExpression(call) if !self.loads(call) => return,
            value => value.span().start,
        };
        if self.evaluate(value).is_some_and(|of| self.question.exports.leads(&of)) {
            self.found.insert(start, false);
        }
    }

    fn loads(&self, call: &CallExpression<'a>) -> bool {
        is_loader(self.called_name(call)) || self.loader_of(&call.callee).is_some()
    }

    /// `const load = () => import("./lib")`
    fn bind_loader(
        &mut self,
        name: Option<&BindingIdentifier<'a>>,
        returned: Option<&Expression<'a>>,
    ) {
        let local = name.and_then(|name| self.local_at(name.span.start));
        if let (Some(local), Some(of)) = (local, returned.and_then(|node| self.evaluate(node))) {
            self.loaders.insert(local, of);
        }
    }

    fn bind_name(&mut self, start: u32, of: &Module) {
        if let Some(local) = self.local_at(start) {
            self.local.insert(local, of.clone());
        }
    }

    fn bind(&mut self, pattern: &BindingPattern<'a>, of: &Origin) {
        match pattern {
            BindingPattern::BindingIdentifier(name) => self.bind_name(name.span.start, &of.module),
            BindingPattern::AssignmentPattern(pattern) => self.bind(&pattern.left, of),
            BindingPattern::ObjectPattern(pattern) => {
                for property in &pattern.properties {
                    let BindingProperty { key, value, shorthand, computed, .. } = property;
                    let Some(key) = self.key_of(key, *computed) else { continue };
                    if let Some(module) = self.read(&of.module, key) {
                        self.bind(value, &Origin { module, ..*of });
                    }
                    let target = match value {
                        BindingPattern::AssignmentPattern(pattern) => &pattern.left,
                        value => value,
                    };
                    self.keep_local_uses(
                        of,
                        key,
                        *shorthand,
                        target
                            .get_binding_identifier()
                            .map(|name| (name.name.as_str(), name.span.start)),
                    );
                }
            }
            BindingPattern::ArrayPattern(_) => {}
        }
    }

    fn assign(&mut self, target: &AssignmentTarget<'a>, of: &Origin) {
        match target {
            AssignmentTarget::AssignmentTargetIdentifier(name) => {
                self.bind_name(name.span.start, &of.module);
            }
            AssignmentTarget::ObjectAssignmentTarget(pattern) => {
                for property in &pattern.properties {
                    self.assign_property(property, of);
                }
            }
            _ => {}
        }
    }

    fn assign_property(&mut self, property: &AssignmentTargetProperty<'a>, of: &Origin) {
        match property {
            AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(property) => {
                let name = word_of(&property.binding);
                if let Some(member) = self.read(&of.module, name) {
                    self.bind_name(name.1, &member);
                }
                self.keep_local_uses(of, name, true, Some(name));
            }
            AssignmentTargetProperty::AssignmentTargetPropertyProperty(property) => {
                let Some(key) = self.key_of(&property.name, property.computed) else { return };
                let target = match &property.binding {
                    AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(target) => {
                        Some(&target.binding)
                    }
                    target => target.as_assignment_target(),
                };
                if let (Some(module), Some(target)) = (self.read(&of.module, key), target) {
                    self.assign(target, &Origin { module, ..*of });
                }
                let name = match target {
                    Some(AssignmentTarget::AssignmentTargetIdentifier(name)) => Some(word_of(name)),
                    _ => None,
                };
                self.keep_local_uses(of, key, false, name);
            }
        }
    }

    /// After `{ fn } = lib`, the variable `fn` is the symbol too.
    fn keep_local_uses(
        &mut self,
        of: &Origin,
        key: Word,
        is_shorthand: bool,
        target: Option<Word>,
    ) {
        let old_name = self.question.old_name;
        let Some(is_key) = self.found.get_mut(&key.1).filter(|_| key.0 == old_name) else { return };
        *is_key |= is_shorthand;
        let same_name = target.filter(|(name, _)| *name == old_name);
        let scope = same_name.and_then(|(_, start)| self.name_at(start)?.scope);
        let Some(scope) = scope else { return };
        let Module { file, package } = &of.module;
        let has_symbol = file.as_ref().is_some_and(|file| self.question.exports.publishes(file));
        let is_certain = of.is_direct && is_shorthand && has_symbol && package.is_none();
        *self.taken_out.entry(scope).or_insert(true) &= is_certain;
    }

    fn key_of(&self, key: &PropertyKey<'a>, is_computed: bool) -> Option<Word<'a>> {
        match key {
            PropertyKey::StaticIdentifier(name) => Some((name.name.as_str(), name.span.start)),
            key => {
                let text = string_text(self.arena, key.as_expression()?)?;
                let is_written = !is_computed || !text.is_empty();
                is_written.then(|| (text, key.span().start))
            }
        }
    }

    fn bind_imports(&mut self, program: &Program<'a>) {
        for statement in &program.body {
            match statement {
                Statement::ImportDeclaration(import) => {
                    let Some(of) = self.resolve(string(self.arena, import.source.value)) else {
                        continue;
                    };
                    for specifier in import.specifiers.iter().flatten() {
                        self.bind_import(specifier, &of);
                    }
                }
                Statement::ExportFromDeclaration(export) => {
                    let Some(of) = self.resolve(string(self.arena, export.source.value)) else {
                        continue;
                    };
                    for ExportSpecifier { local, .. } in &export.specifiers {
                        let name = local.name().as_str();
                        self.take_import(name, name, local.span().start, &of);
                    }
                }
                _ => {}
            }
        }
    }

    fn bind_import(&mut self, specifier: &ImportDeclarationSpecifier<'a>, of: &Module) {
        let (local, imported, start) = match specifier {
            ImportDeclarationSpecifier::ImportNamespaceSpecifier(it) => {
                self.imported.insert(it.local.name.as_str(), of.clone());
                return;
            }
            ImportDeclarationSpecifier::ImportDefaultSpecifier(it) => {
                (it.local.name.as_str(), "default", it.span.start)
            }
            ImportDeclarationSpecifier::ImportSpecifier(it) => {
                (it.local.name.as_str(), it.imported.name().as_str(), it.imported.span().start)
            }
        };
        if let Some(target) = self.member(of, imported) {
            self.imported.insert(local, target);
        }
        self.take_import(local, imported, start, of);
    }

    fn take_import(&mut self, local: &str, imported: &str, start: u32, of: &Module) {
        let old_name = self.question.old_name;
        if imported == old_name && self.question.exports.offers(of) {
            self.found.entry(start).or_insert(false);
            self.takes_from_import |= local == old_name;
        }
    }

    /// The name stands at a place that no other rule follows.
    fn note_read(&mut self, name: Word) {
        if self.followed.contains(&name.1) {
            return;
        }
        let of = self.value_of(name).filter(|of| !of.is_unknown());
        self.has_escaped |= of.is_some_and(|of| self.question.exports.offers(&of));
    }

    fn follow(&mut self, node: &Expression<'a>) {
        let inner = match node {
            Expression::Identifier(name) => {
                self.followed.insert(name.span.start);
                return;
            }
            Expression::AwaitExpression(node) => &node.argument,
            Expression::TSAsExpression(node) => &node.expression,
            Expression::TSNonNullExpression(node) => &node.expression,
            Expression::TSSatisfiesExpression(node) => &node.expression,
            Expression::TSTypeAssertion(node) => &node.expression,
            _ => return,
        };
        self.follow(inner);
    }

    fn see_member(&mut self, object: &Expression<'a>, (name, start): Word) {
        self.follow(object);
        if name != self.question.old_name {
            return;
        }
        let of = self.evaluate(object);
        self.report(of.as_ref(), start);
        if of.is_none() && object.is_identifier_reference() {
            self.unknown_receivers.push(start);
        }
    }

    fn see_mock(&mut self, call: &CallExpression<'a>) {
        let Some(first) = call.arguments.first().and_then(Argument::as_expression) else { return };
        let of = string_text(self.arena, first).and_then(|path| self.resolve(path)).or_else(|| {
            let is_import = matches!(first, Expression::ImportExpression(_));
            if is_import { self.evaluate(first) } else { None }
        });
        let Some(of) = of.filter(|of| self.question.exports.offers(of)) else { return };
        let mut keys = Keys { finder: self, found: Vec::new() };
        for argument in call.arguments.iter().skip(1) {
            keys.visit_argument(argument);
        }
        for start in keys.found {
            self.report(Some(&of), start);
        }
    }
}

fn word_of<'a>(name: &IdentifierReference<'a>) -> Word<'a> {
    (name.name.as_str(), name.span.start)
}

/// What a function gives back, if its body says so at the top.
fn returned<'n, 'a>(body: &'n FunctionBody<'a>) -> Option<&'n Expression<'a>> {
    body.statements.iter().find_map(|statement| match statement {
        Statement::ReturnStatement(it) => Some(it.argument.as_ref()),
        _ => None,
    })?
}

fn returned_by<'n, 'a>(function: &'n Expression<'a>) -> Option<&'n Expression<'a>> {
    match function {
        Expression::ArrowFunctionExpression(arrow) => match arrow.get_expression() {
            Some(value) => Some(value),
            None => returned(arrow.get_function_body()?),
        },
        Expression::FunctionExpression(function) => returned(function.body.as_ref()?),
        _ => None,
    }
}

fn parameters_of<'n, 'a>(function: &'n Expression<'a>) -> Option<&'n FormalParameters<'a>> {
    match function {
        Expression::ArrowFunctionExpression(arrow) => Some(&arrow.params),
        Expression::FunctionExpression(function) => Some(&function.params),
        _ => None,
    }
}

impl<'a> Visit<'a> for Finder<'_, 'a> {
    fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
        self.note_read(word_of(it));
    }

    fn visit_binding_identifier(&mut self, it: &BindingIdentifier<'a>) {
        self.note_read((it.name.as_str(), it.span.start));
    }

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        let name = it.id.get_binding_identifier();
        if let Some(value) = &it.init {
            if let Some(of) = self.origin(value) {
                self.bind(&it.id, &of);
            }
            self.bind_loader(name, returned_by(value));
            self.follow(value);
        }
        let types = it.type_annotation.as_ref();
        let typed = types.and_then(|types| self.evaluate_type(&types.type_annotation));
        if let Some(module) = typed {
            self.bind(&it.id, &Origin { module, is_direct: false });
        }
        self.followed.extend(name.map(|name| name.span.start));
        walk::walk_variable_declarator(self, it);
    }

    fn visit_formal_parameter(&mut self, it: &FormalParameter<'a>) {
        let types = it.type_annotation.as_ref();
        let typed = types.and_then(|types| self.evaluate_type(&types.type_annotation));
        if let Some(module) = typed {
            self.bind(&it.pattern, &Origin { module, is_direct: false });
        }
        walk::walk_formal_parameter(self, it);
    }

    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        if it.r#type == FunctionType::FunctionDeclaration {
            self.bind_loader(it.id.as_ref(), it.body.as_ref().and_then(|body| returned(body)));
        }
        walk::walk_function(self, it, flags);
    }

    fn visit_assignment_expression(&mut self, it: &AssignmentExpression<'a>) {
        if let Some(of) = self.origin(&it.right) {
            self.assign(&it.left, &of);
        }
        if it.left.as_member_expression().is_some() {
            self.report_stored(&it.right);
        }
        walk::walk_assignment_expression(self, it);
    }

    fn visit_object_expression(&mut self, it: &ObjectExpression<'a>) {
        for property in &it.properties {
            self.report_stored(match property {
                ObjectPropertyKind::ObjectProperty(property) => &property.value,
                ObjectPropertyKind::SpreadProperty(spread) => &spread.argument,
            });
        }
        walk::walk_object_expression(self, it);
    }

    fn visit_array_expression(&mut self, it: &ArrayExpression<'a>) {
        for element in &it.elements {
            let value = match element {
                ArrayExpressionElement::SpreadElement(spread) => Some(&spread.argument),
                element => element.as_expression(),
            };
            if let Some(value) = value {
                self.report_stored(value);
            }
        }
        walk::walk_array_expression(self, it);
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        if let Some(value) = &it.value {
            self.report_stored(value);
        }
        walk::walk_property_definition(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let first = it.arguments.first().and_then(Argument::as_expression);
        let name = self.called_name(it);
        if name == "then"
            && let Some(of) =
                it.callee.as_member_expression().and_then(|it| self.origin(it.object()))
            && let Some(parameter) = first.and_then(parameters_of).and_then(|it| it.items.first())
        {
            self.bind(&parameter.pattern, &of);
        }
        // `vi.spyOn(L, "fn")`
        if let Some(Expression::Identifier(object)) = first {
            let old_name = self.question.old_name;
            let named = it.arguments.iter().find_map(|argument| match argument {
                Argument::StringLiteral(text) if text.value == old_name => Some(text.span.start),
                _ => None,
            });
            if let Some(start) = named {
                self.report(self.value_of(word_of(object)).as_ref(), start);
            }
        }
        if name.to_ascii_lowercase().contains("mock") {
            self.see_mock(it);
        }
        walk::walk_call_expression(self, it);
    }

    fn visit_static_member_expression(&mut self, it: &StaticMemberExpression<'a>) {
        self.see_member(&it.object, (it.property.name.as_str(), it.property.span.start));
        walk::walk_static_member_expression(self, it);
    }

    fn visit_computed_member_expression(&mut self, it: &ComputedMemberExpression<'a>) {
        self.follow(&it.expression);
        let start = it.expression.span().start;
        if let Some(name) = string_text(self.arena, &it.expression) {
            self.see_member(&it.object, (name, start));
        } else {
            self.follow(&it.object);
            if is_open(&it.expression) {
                self.report(self.evaluate(&it.object).as_ref(), start);
            }
        }
        walk::walk_computed_member_expression(self, it);
    }

    fn visit_jsx_element_name(&mut self, it: &JSXElementName<'a>) {
        if let JSXElementName::MemberExpression(member) = it {
            self.visit_jsx_member_expression(member);
        }
    }

    fn visit_jsx_member_expression(&mut self, it: &JSXMemberExpression<'a>) {
        if let Some(of) = self.evaluate_tag(&it.object) {
            self.read(&of, (it.property.name.as_str(), it.property.span.start));
        }
        if let JSXMemberExpressionObject::MemberExpression(member) = &it.object {
            self.visit_jsx_member_expression(member);
        }
    }

    /// `import L = require("./lib")`, `import inner = L.fn`
    fn visit_ts_import_equals_declaration(&mut self, it: &TSImportEqualsDeclaration<'a>) {
        let of = match &it.module_reference {
            TSModuleReference::ExternalModuleReference(module) => {
                self.resolve(string(self.arena, module.expression.value))
            }
            TSModuleReference::IdentifierReference(name) => {
                self.followed.insert(name.span.start);
                self.value_of(word_of(name))
            }
            TSModuleReference::QualifiedName(name) => self
                .evaluate_name(&name.left)
                .and_then(|of| self.member(&of, name.right.name.as_str())),
        };
        if let Some(of) = of {
            self.imported.insert(it.id.name.as_str(), of);
        }
        self.followed.insert(it.id.span.start);
        walk::walk_ts_import_equals_declaration(self, it);
    }

    fn visit_import_namespace_specifier(&mut self, _: &ImportNamespaceSpecifier<'a>) {}

    fn visit_export_specifier(&mut self, _: &ExportSpecifier<'a>) {}

    fn visit_ts_type_query(&mut self, it: &TSTypeQuery<'a>) {
        if let Some(TSTypeName::IdentifierReference(name)) = it.expr_name.as_ts_type_name() {
            self.followed.insert(name.span.start);
        }
        let of = match &it.expr_name {
            TSTypeQueryExprName::TSImportType(import) => self.evaluate_import_type(import),
            name => name.as_ts_type_name().and_then(|name| self.evaluate_name(name)),
        };
        self.has_type_of_module |= of.is_some_and(|of| self.question.exports.offers(&of));
        walk::walk_ts_type_query(self, it);
    }

    fn visit_ts_literal_type(&mut self, it: &TSLiteralType<'a>) {
        if let TSLiteral::StringLiteral(name) = &it.literal
            && string(self.arena, name.value) == self.question.old_name
        {
            self.named_in_types.push(name.span.start);
        }
    }

    fn visit_ts_qualified_name(&mut self, it: &TSQualifiedName<'a>) {
        if let Some(of) = self.evaluate_name(&it.left) {
            self.read(&of, (it.right.name.as_str(), it.right.span.start));
        }
        if let TSTypeName::QualifiedName(left) = &it.left {
            self.visit_ts_qualified_name(left);
        }
    }

    fn visit_ts_indexed_access_type(&mut self, it: &TSIndexedAccessType<'a>) {
        if let TSType::TSLiteralType(index) = &it.index_type
            && let TSLiteral::StringLiteral(name) = &index.literal
            && let Some(of) = self.evaluate_type(&it.object_type)
        {
            self.read(&of, (string(self.arena, name.value), name.span.start));
        }
        walk::walk_ts_indexed_access_type(self, it);
    }

    /// `import("./lib").core.fn`
    fn visit_ts_import_type(&mut self, it: &TSImportType<'a>) {
        let mut names = Vec::new();
        let mut qualifier = it.qualifier.as_ref();
        while let Some(TSImportTypeQualifier::QualifiedName(name)) = qualifier {
            names.push((name.right.name.as_str(), name.right.span.start));
            qualifier = Some(&name.left);
        }
        if let Some(TSImportTypeQualifier::Identifier(name)) = qualifier {
            names.push((name.name.as_str(), name.span.start));
        }
        let mut of = self.resolve(string(self.arena, it.source.value));
        for name in names.into_iter().rev() {
            of = of.and_then(|of| self.read(&of, name));
        }
        walk::walk_ts_import_type(self, it);
    }

    /// `declare module "./lib" { interface T {} }`
    fn visit_ts_external_module_declaration(&mut self, it: &TSExternalModuleDeclaration<'a>) {
        let of = self.resolve(string(self.arena, it.id.value));
        for statement in it.body.iter().flat_map(|body| &body.body) {
            let declaration = match statement {
                Statement::ExportDeclaration(export) => Some(&export.declaration),
                statement => statement.as_declaration(),
            };
            let name = declaration.and_then(Declaration::id);
            if let Some(name) = name.filter(|name| name.name == self.question.old_name) {
                self.report(of.as_ref(), name.span.start);
            }
        }
        walk::walk_ts_external_module_declaration(self, it);
    }
}

/// `L[name]`: it may be any member. `L[0]` and `L[Symbol.iterator]` aren't.
fn is_open(key: &Expression) -> bool {
    let is_symbol = matches!(key, Expression::StaticMemberExpression(member)
        if member.object.is_specific_id("Symbol"));
    !(key.is_literal() || is_symbol)
}

/// The keys that a mock gives its module.
struct Keys<'f, 'q, 'a> {
    finder: &'f Finder<'q, 'a>,
    found: Vec<u32>,
}

impl<'a> Keys<'_, '_, 'a> {
    fn see(&mut self, key: &PropertyKey<'a>, is_computed: bool) {
        let key = self.finder.key_of(key, is_computed);
        let old_name = self.finder.question.old_name;
        self.found.extend(key.filter(|(name, _)| *name == old_name).map(|(_, start)| start));
    }
}

impl<'a> Visit<'a> for Keys<'_, '_, 'a> {
    fn visit_object_property(&mut self, it: &ObjectProperty<'a>) {
        self.see(&it.key, it.computed);
        walk::walk_object_property(self, it);
    }

    fn visit_binding_property(&mut self, it: &BindingProperty<'a>) {
        self.see(&it.key, it.computed);
        walk::walk_binding_property(self, it);
    }
}
