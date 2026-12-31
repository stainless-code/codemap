//! The walk over a component: its script, then its template.

use oxc::ast::ast::Statement;
use oxc::ast_visit::Visit;
use oxc::span::GetSpan;
use rustc_hash::FxHashSet;

use super::{ComponentFile, Element, Name, Part};
use crate::ast::FunctionValue;
use crate::patterns::plain_symbol;
use crate::rows::{ExportKind, ExportRow, ScopeKind, SymbolKind, SymbolRow};
use crate::walk::Walk;

/// What the template can name.
struct Declared<'a>(FxHashSet<&'a str>);

impl<'a> Walk<'a> {
    pub(crate) fn component_file(&mut self, file: &ComponentFile<'a>) {
        let program = file.script.program;
        self.symbols.program(&self.cx, program);
        let is_inside = |statement: &&Statement| match file.setup {
            Some(setup) if setup.contains_inclusive(statement.span()) => {
                !is_of_the_module(statement)
            }
            _ => matches!(statement, Statement::ExportDefaultDeclaration(_)),
        };
        for statement in program.body.iter().filter(|statement| !is_inside(statement)) {
            self.visit_statement(statement);
        }
        let last = self.cx.lines.line(codemap_text::count(self.cx.source.len()).saturating_sub(1));
        self.push_component(file.name, last);
        self.complexity.enter_function(None);
        self.components.enter(file.name);
        self.components.note_jsx();
        self.imports.enter_function(false);
        self.behavior.enter_function();
        if let Some(generics) = file.generics.and_then(|it| it.type_parameters.as_deref()) {
            self.cx.push_type_params(Some(generics), Some(file.name));
            self.visit_ts_type_parameter_declaration(generics);
        }
        self.cx.push_props(program.body.iter().filter(is_inside), file.name);
        for statement in program.body.iter().filter(is_inside) {
            self.visit_statement(statement);
        }
        let declared = self.declared();
        if file.setup.is_none() {
            // `{{ total }}` is a member of the component, never a name of the script.
            // `<Cart />` is what `components: { Cart }` has.
            self.references.hide_all(self.cx.scopes.lookup_id());
        }
        self.parts(&file.template, &declared);
        self.references.show_all();
        self.behavior.exit_function();
        self.imports.exit_function(false);
        self.components.exit(&mut self.cx, file.name, None);
        self.complexity.exit_function(&mut self.cx.rows.symbols);
        self.cx.scopes.pop();
        self.finish_program(program);
    }

    /// The symbol that `import Shop from "./Shop.vue"` leads to, and its scope.
    fn push_component(&mut self, name: &'a str, last_line: u32) {
        let cx = &mut self.cx;
        let symbol = cx.symbol_index();
        cx.rows.symbols.push(SymbolRow {
            line_end: last_line,
            signature: cx.arena.alloc_concat_strs_array(["component ", name]),
            is_exported: true,
            is_default_export: true,
            scope_local_id: Some(0),
            ..plain_symbol(name, SymbolKind::Component, 1)
        });
        // Vue has a default export for every file, also for one that writes none.
        cx.rows.exports.retain(|export| !export.is_default);
        cx.rows.exports.push(ExportRow {
            name: "default",
            kind: ExportKind::Value,
            is_default: true,
            re_export_source: None,
            re_export_imported_name: Some(name),
            line_start: 1,
            line_end: last_line,
            column_start: 0,
            column_end: 0,
            local_line: None,
            local_column: None,
            is_re_export: false,
            statement_line_start: None,
            is_type_only: false,
        });
        cx.scopes.push(ScopeKind::Function, name, (1, last_line));
        cx.scopes.set_symbol(Some(symbol));
    }

    fn declared(&self) -> Declared<'a> {
        let rows = &self.cx.rows;
        let own = self.cx.scopes.declaration_id();
        let is_seen =
            |symbol: &&SymbolRow| symbol.scope_local_id.is_none_or(|id| id == 0 || id == own);
        let symbols = rows.symbols.iter().filter(is_seen).map(|symbol| symbol.name);
        Declared(rows.import_specifiers.iter().map(|one| one.local_name).chain(symbols).collect())
    }

    fn parts(&mut self, parts: &[Part<'a>], declared: &Declared<'a>) {
        for part in parts {
            match part {
                Part::Code(code) => self.visit_expression(code),
                Part::Written(code) => {
                    self.references.written(&self.cx, code);
                    self.visit_expression(code);
                }
                Part::Name(name) => self.name(name, declared),
                Part::Names { function, inside } => {
                    self.enter_unnamed_function(FunctionValue::Arrow(function), ScopeKind::Arrow);
                    self.visit_formal_parameters(&function.params);
                    self.parts(inside, declared);
                    self.cx.scopes.pop_if("");
                }
                Part::Element(element) => self.element(element, declared),
            }
        }
    }

    fn name(&mut self, it: &Name<'a>, declared: &Declared<'a>) {
        if it.only_if_declared && !declared.0.contains(it.text) {
            return;
        }
        if it.is_shorthand {
            self.references.shorthand(it.span);
        }
        self.references.identifier(&mut self.cx, it.text, it.span, false);
    }

    fn element(&mut self, element: &Element<'a>, declared: &Declared<'a>) {
        let known = element.names.iter().find(|name| declared.0.contains(**name));
        let name = known.or_else(|| element.names.first()).copied();
        self.jsx.enter_tag(&mut self.cx, element, name);
        if let Some(name) = name {
            for span in std::iter::once(element.name_span).chain(element.end_name_span) {
                self.references.jsx_name(&mut self.cx, name, span);
            }
        }
        self.parts(&element.parts, declared);
        self.jsx.exit();
    }
}

/// What the compiler takes out of the function of the component.
fn is_of_the_module(statement: &Statement) -> bool {
    statement.is_module_declaration()
        || matches!(
            statement,
            Statement::TSInterfaceDeclaration(_) | Statement::TSTypeAliasDeclaration(_)
        )
}
