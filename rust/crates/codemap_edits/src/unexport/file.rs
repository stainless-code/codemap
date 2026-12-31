//! The exports in one file, and which of them the others need.

use codemap_js::Source;
use codemap_js::oxc::ast::ast::{
    ArrowFunctionExpression, BindingPattern, Declaration, ExportNamedDeclaration, Function,
    IdentifierReference, ModuleExportName, PropertyDefinition, Statement, TSTypeQuery,
    TSTypeQueryExprName, VariableDeclarator,
};
use codemap_js::oxc::ast_visit::{Visit, walk};
use codemap_js::oxc::span::Span;
use codemap_js::oxc::syntax::scope::ScopeFlags;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::sources::is_module_statement;

/// Where a name is exported.
#[derive(Clone, Debug)]
pub(super) enum How {
    /// `export const a = 1`, with every name that the word is for.
    Keyword { statement: Span, names: Vec<String> },
    /// `export { a as b }`: the place in the list.
    List { list: usize, at: usize },
}

pub(super) struct Export {
    /// As others import it.
    pub(super) name: String,
    pub(super) local: String,
    pub(super) how: How,
}

/// `export { a, b }`
pub(super) struct List {
    pub(super) names: Vec<Span>,
}

#[derive(Default)]
struct Declared {
    /// An `interface` and a `const` can share a name.
    times: usize,
    /// Its name can stand in the type of something else.
    is_type: bool,
    in_type: Names,
}

/// What a declaration needs that others can see.
#[derive(Default)]
struct Names {
    all: FxHashSet<String>,
    /// `typeof a`
    values: FxHashSet<String>,
}

#[derive(Default)]
pub(super) struct Exports {
    pub(super) own: Vec<Export>,
    pub(super) lists: Vec<List>,
    /// Imports and other exports, which keep the file a module.
    pub(super) other_statements: usize,
    declared: FxHashMap<String, Declared>,
    /// What `export default` and the like need.
    others: Names,
}

impl Exports {
    pub(super) fn of(source: &Source) -> Self {
        source.walk(|program| {
            let mut exports = Self::default();
            for statement in &program.body {
                exports.add(statement);
            }
            exports
        })
    }

    fn add(&mut self, statement: &Statement) {
        match statement {
            Statement::ExportDeclaration(it) => {
                let names = self.declare(&it.declaration);
                if names.is_empty() {
                    self.other_statements += 1;
                }
                self.own.extend(names.iter().map(|name| Export {
                    name: name.clone(),
                    local: name.clone(),
                    how: How::Keyword { statement: it.span, names: names.clone() },
                }));
            }
            Statement::ExportNamedDeclaration(it) => self.add_list(it),
            _ => {
                if let Some(declaration) = statement.as_declaration() {
                    self.declare(declaration);
                } else if is_module_statement(statement) {
                    Signature(&mut self.others).visit_statement(statement);
                }
                self.other_statements += usize::from(is_module_statement(statement));
            }
        }
    }

    fn add_list(&mut self, it: &ExportNamedDeclaration) {
        let list = self.lists.len();
        self.lists.push(List { names: it.specifiers.iter().map(|name| name.span).collect() });
        for (at, specifier) in it.specifiers.iter().enumerate() {
            let text = |name: &ModuleExportName| name.name().to_string();
            self.own.push(Export {
                name: text(&specifier.exported),
                local: text(&specifier.local),
                how: How::List { list, at },
            });
        }
    }

    /// Gives the names of a declaration.
    fn declare(&mut self, declaration: &Declaration) -> Vec<String> {
        let mut names = Vec::new();
        let mut is_type = true;
        match declaration {
            Declaration::VariableDeclaration(it) => {
                is_type = false;
                for one in &it.declarations {
                    add_names(&one.id, &mut names);
                }
            }
            Declaration::FunctionDeclaration(it) => {
                is_type = false;
                names.extend(it.id.iter().map(|id| id.name.to_string()));
            }
            Declaration::ClassDeclaration(it) => {
                names.extend(it.id.iter().map(|id| id.name.to_string()));
            }
            Declaration::TSTypeAliasDeclaration(it) => names.push(it.id.name.to_string()),
            Declaration::TSInterfaceDeclaration(it) => names.push(it.id.name.to_string()),
            Declaration::TSEnumDeclaration(it) => names.push(it.id.name.to_string()),
            Declaration::TSNamespaceDeclaration(_)
            | Declaration::TSExternalModuleDeclaration(_)
            | Declaration::TSGlobalDeclaration(_)
            | Declaration::TSImportEqualsDeclaration(_) => {
                Signature(&mut self.others).visit_declaration(declaration);
            }
        }
        for name in &names {
            let declared = self.declared.entry(name.clone()).or_default();
            declared.times += 1;
            declared.is_type |= is_type;
            Signature(&mut declared.in_type).visit_declaration(declaration);
        }
        names
    }

    pub(super) fn is_merged(&self, local: &str) -> bool {
        self.declared.get(local).is_some_and(|declared| declared.times > 1)
    }

    /// Takes out of `removed` what the exports that stay show in their types:
    /// another file can use such a type without its name, and then a declaration
    /// file has to name it.
    pub(super) fn keep_shown(&self, removed: &mut FxHashSet<usize>) -> Vec<usize> {
        let mut kept = Vec::new();
        loop {
            let shown = self.shown_without(removed);
            let is_shown = |at: &usize| {
                let local = &self.own[*at].local;
                let is_type = self.declared.get(local).is_some_and(|declared| declared.is_type);
                shown.values.contains(local) || is_type && shown.all.contains(local)
            };
            let mut again: Vec<usize> = removed.iter().copied().filter(is_shown).collect();
            if again.is_empty() {
                return kept;
            }
            again.sort_unstable();
            for at in &again {
                removed.remove(at);
            }
            kept.extend(again);
        }
    }

    /// Every name that the types of the other exports need, also through a type
    /// that isn't exported.
    fn shown_without(&self, removed: &FxHashSet<usize>) -> Names {
        let stays = self.own.iter().enumerate().filter(|(at, _)| !removed.contains(at));
        let mut open: Vec<&str> = stays.map(|(_, export)| &*export.local).collect();
        open.extend(self.others.all.iter().map(String::as_str));
        let mut seen = FxHashSet::default();
        let mut shown = Names::default();
        shown.all.extend(self.others.all.iter().cloned());
        shown.values.extend(self.others.values.iter().cloned());
        while let Some(name) = open.pop() {
            let Some(declared) = self.declared.get(name).filter(|_| seen.insert(name)) else {
                continue;
            };
            shown.all.extend(declared.in_type.all.iter().cloned());
            shown.values.extend(declared.in_type.values.iter().cloned());
            open.extend(declared.in_type.all.iter().map(String::as_str));
        }
        shown
    }
}

fn add_names(pattern: &BindingPattern, names: &mut Vec<String>) {
    match pattern {
        BindingPattern::BindingIdentifier(id) => names.push(id.name.to_string()),
        BindingPattern::ObjectPattern(it) => {
            it.properties.iter().for_each(|property| add_names(&property.value, names));
            it.rest.iter().for_each(|rest| add_names(&rest.argument, names));
        }
        BindingPattern::ArrayPattern(it) => {
            it.elements.iter().flatten().for_each(|element| add_names(element, names));
            it.rest.iter().for_each(|rest| add_names(&rest.argument, names));
        }
        BindingPattern::AssignmentPattern(it) => add_names(&it.left, names),
    }
}

/// Collects the names in the type of a declaration. Where a type is written
/// down, the code behind it says nothing more.
struct Signature<'n>(&'n mut Names);

impl<'a> Visit<'a> for Signature<'_> {
    fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
        self.0.all.insert(it.name.to_string());
    }

    fn visit_ts_type_query(&mut self, it: &TSTypeQuery<'a>) {
        if let TSTypeQueryExprName::IdentifierReference(name) = &it.expr_name {
            self.0.values.insert(name.name.to_string());
        }
        walk::walk_ts_type_query(self, it);
    }

    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        let Some(return_type) = &it.return_type else {
            return walk::walk_function(self, it, flags);
        };
        it.type_parameters.iter().for_each(|types| self.visit_ts_type_parameter_declaration(types));
        self.visit_formal_parameters(&it.params);
        self.visit_ts_type_annotation(return_type);
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        let Some(return_type) = &it.return_type else {
            return walk::walk_arrow_function_expression(self, it);
        };
        it.type_parameters.iter().for_each(|types| self.visit_ts_type_parameter_declaration(types));
        self.visit_formal_parameters(&it.params);
        self.visit_ts_type_annotation(return_type);
    }

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        match &it.type_annotation {
            Some(annotation) => self.visit_ts_type_annotation(annotation),
            None => walk::walk_variable_declarator(self, it),
        }
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        match &it.type_annotation {
            Some(annotation) => {
                self.visit_property_key(&it.key);
                self.visit_ts_type_annotation(annotation);
            }
            None => walk::walk_property_definition(self, it),
        }
    }
}
