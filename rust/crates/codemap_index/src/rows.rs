//! Puts what the parsers found into rows of the index, in the order in which
//! the TypeScript version stores them.

use codemap_css::Stylesheet;
use codemap_db::rows::{Cell, Rows, Table};
use codemap_js::{DecoratorRow, DecoratorTarget, FileRows, ScriptRows, SymbolKind, SymbolRow};
use codemap_text::{Marker, Suppression, count};

pub(crate) fn add_markers(rows: &mut Rows, path: Cell, markers: &[Marker]) {
    rows.table(Table::Markers, markers, |row, marker| {
        row.add(&[
            &path,
            &marker.line_number,
            &marker.kind,
            &marker.content,
            &marker.column_start,
            &marker.column_end,
        ]);
    });
}

pub(crate) fn add_suppressions(rows: &mut Rows, path: Cell, suppressions: &[Suppression]) {
    rows.table(Table::Suppressions, suppressions, |row, suppression| {
        row.add(&[&path, &suppression.line_number, &suppression.recipe_id]);
    });
}

/// Comes after the imports, because they tell whether a file starts programs.
pub(crate) fn add_loads(rows: &mut Rows, path: &str, source: &str) {
    let imports = rows.read(Table::Imports, ["source"]);
    let starts_programs =
        imports.filter_map(|[source]| source.text()).any(codemap_loads::starts_programs)
            || rows
                .read(Table::DynamicImports, ["source_kind"])
                .any(|[kind]| kind.text() == Some("expression"));
    let loads = codemap_loads::loads_of(path, source, starts_programs);
    if loads.is_empty() {
        return;
    }
    let place = rows.text(path);
    rows.table(Table::FileLoads, &loads, |row, load| {
        let kind = Cell::Fixed(load.kind.as_str());
        row.add(&[&place, &kind, &load.name, &load.target, &load.condition, &load.line]);
    });
}

pub(crate) fn add_stylesheet(rows: &mut Rows, path: Cell, sheet: &Stylesheet) {
    rows.table(Table::CssVariables, &sheet.variables, |row, variable| {
        row.add(&[&path, &variable.name, &variable.value, &variable.scope, &variable.line_number]);
    });
    rows.table(Table::CssClasses, &sheet.classes, |row, class| {
        row.add(&[&path, &class.name, &class.is_module, &class.line_number]);
    });
    rows.table(Table::CssKeyframes, &sheet.keyframes, |row, keyframes| {
        row.add(&[&path, &keyframes.name, &keyframes.line_number]);
    });
    rows.table(Table::Imports, &sheet.imports, |row, import| {
        let (kind, specifiers) = (Cell::Fixed("import"), Cell::Fixed("[]"));
        let line = import.line_number;
        row.add(&[
            &path,
            &import.source,
            &kind,
            &specifiers,
            &false,
            &line,
            &Cell::Null,
            &Cell::Null,
        ]);
    });
}

pub(crate) fn add_script(rows: &mut Rows, path: Cell, file: &FileRows) {
    add_symbols(rows, path, &file.symbols);
    add_imports(rows, path, &file.imports, &file.import_specifiers);
    add_names(rows, path, file);
    add_functions(rows, path, file);
    add_exports(rows, path, &file.exports);
    add_types(rows, path, file);
    add_calls(rows, path, file);
    add_dynamic_imports(rows, path, &file.dynamic_imports);
    add_jsx(rows, path, file);
    add_behavior(rows, path, file);
}

pub(crate) fn add_script_parts(rows: &mut Rows, path: Cell, parts: &ScriptRows) {
    add_imports(rows, path, &parts.imports, &parts.import_specifiers);
    add_exports(rows, path, &parts.exports);
    add_dynamic_imports(rows, path, &parts.dynamic_imports);
    add_runtime_markers(rows, path, &parts.runtime_markers);
}

pub(crate) fn add_symbols(rows: &mut Rows, path: Cell, symbols: &[SymbolRow]) {
    rows.table(Table::Symbols, symbols, |row, symbol| {
        row.add(&[
            &path,
            &symbol.name,
            &Cell::Fixed(symbol.kind.as_str()),
            &symbol.line_start,
            &symbol.line_end,
            &symbol.signature,
            &symbol.is_exported,
            &symbol.is_default_export,
            &symbol.members,
            &symbol.doc_comment,
            &symbol.value,
            &symbol.parent_name,
            &symbol.visibility.map(Cell::Fixed),
            &symbol.complexity,
            &symbol.cognitive_complexity,
            &symbol.name_line.unwrap_or(symbol.line_start),
            &symbol.name_column_start,
            &symbol.name_column_end,
            &symbol.scope_local_id.unwrap_or(0),
            &symbol.body_line_count,
            &symbol.param_count,
            &symbol.nesting_depth,
            &symbol.return_type,
            &symbol.is_async,
            &symbol.is_generator,
            &symbol.body_hash,
            &symbol.class_scope_id,
            &symbol.value_type.map(codemap_js::ValueType::to_json),
            &symbol.object_path,
        ]);
    });
}

fn add_imports(
    rows: &mut Rows,
    path: Cell,
    imports: &[codemap_js::ImportRow],
    specifiers: &[codemap_js::ImportSpecifierRow],
) {
    rows.table(Table::Imports, imports, |row, import| {
        row.add(&[
            &path,
            &import.source,
            &Cell::Fixed(import.kind.as_str()),
            &import.specifiers,
            &import.is_type_only,
            &import.line_number,
            &import.line_end,
            &Cell::Null,
        ]);
    });
    let import_count = count(imports.len());
    rows.table(Table::ImportSpecifiers, specifiers, |row, specifier| {
        let index = specifier.import_index;
        row.add(&[
            &path,
            &(index < import_count).then_some(Cell::Id(Table::Imports, index)),
            &specifier.source,
            &specifier.line,
            &specifier.column_start,
            &specifier.column_end,
            &specifier.imported_name,
            &specifier.imported_line,
            &specifier.imported_column,
            &specifier.local_name,
            &Cell::Fixed(specifier.kind.as_str()),
            &specifier.is_type_only,
            &specifier.specifier_column_start,
            &specifier.specifier_column_end,
        ]);
    });
}

fn add_names(rows: &mut Rows, path: Cell, file: &FileRows) {
    rows.table(Table::Scopes, &file.scopes, |row, scope| {
        row.add(&[
            &path,
            &scope.local_id,
            &Cell::Fixed(scope.kind.as_str()),
            &scope.parent_local_id,
            &scope.line_start,
            &scope.line_end,
            &scope.owner_symbol_name,
        ]);
    });
    rows.table(Table::References, &file.references, |row, reference| {
        row.add(&[
            &path,
            &reference.name,
            &reference.line_start,
            &reference.column_start,
            &reference.column_end,
            &Cell::Fixed(reference.kind.as_str()),
            &reference.scope_local_id,
            &reference.is_write,
            &reference.is_optional_member,
            &reference.is_shorthand,
            &reference.unindexed_scope_local_id,
            &reference.is_qualifier,
            &reference.taken_members,
            &None::<&str>,
        ]);
    });
}

fn add_functions(rows: &mut Rows, path: Cell, file: &FileRows) {
    rows.table(Table::FileMetrics, [&file.file_metrics], |row, metrics| {
        row.add(&[
            &path,
            &metrics.total_lines,
            &metrics.code_lines,
            &metrics.blank_lines,
            &metrics.comment_lines,
            &metrics.let_count,
            &metrics.const_count,
            &metrics.var_count,
            &metrics.function_count,
            &metrics.arrow_count,
            &metrics.class_count,
            &metrics.interface_count,
            &metrics.export_count,
        ]);
    });
    rows.table(Table::FunctionParams, &file.function_params, |row, param| {
        row.add(&[
            &path,
            &param.owner_name,
            &Cell::Fixed(param.owner_kind.as_str()),
            &param.position,
            &param.name,
            &param.type_text,
            &param.default_text,
            &param.is_rest,
            &param.is_optional,
            &param.line_start,
            &param.column_start,
            &param.column_end,
        ]);
    });
    add_runtime_markers(rows, path, &file.runtime_markers);
    add_test_suites(rows, path, &file.test_suites);
}

fn add_runtime_markers(rows: &mut Rows, path: Cell, markers: &[codemap_js::RuntimeMarkerRow]) {
    rows.table(Table::RuntimeMarkers, markers, |row, marker| {
        row.add(&[
            &path,
            &Cell::Fixed(marker.kind.as_str()),
            &marker.line_start,
            &marker.column_start,
            &marker.column_end,
            &marker.detail,
            &marker.scope_local_id,
        ]);
    });
}

pub(crate) fn add_test_suites(rows: &mut Rows, path: Cell, suites: &[codemap_js::TestSuiteRow]) {
    rows.table(Table::TestSuites, suites, |row, suite| {
        row.add(&[
            &path,
            &suite.name,
            &Cell::Fixed(suite.kind.as_str()),
            &suite.line_start,
            &suite.line_end,
            &suite.parent_index.map(|index| Cell::Id(Table::TestSuites, index)),
            &suite.is_skipped,
            &suite.is_only,
            &suite.is_todo,
            &suite.is_conditional,
            &Cell::Fixed(suite.framework.as_str()),
        ]);
    });
}

fn add_exports(rows: &mut Rows, path: Cell, exports: &[codemap_js::ExportRow]) {
    rows.table(Table::Exports, exports, |row, export| {
        row.add(&[
            &path,
            &export.name,
            &Cell::Fixed(export.kind.as_str()),
            &export.is_default,
            &export.re_export_source,
            &export.re_export_imported_name,
            &export.line_start,
            &export.line_end,
            &export.column_start,
            &export.column_end,
            &export.local_line,
            &export.local_column,
            &export.is_re_export,
            &export.statement_line_start,
            &export.is_type_only,
        ]);
    });
}

fn add_types(rows: &mut Rows, path: Cell, file: &FileRows) {
    rows.table(Table::Components, &file.components, |row, component| {
        row.add(&[
            &path,
            &component.name,
            &component.props_type,
            &component.hooks_used,
            &component.is_default_export,
        ]);
    });
    rows.table(Table::TypeMembers, &file.type_members, |row, member| {
        row.add(&[
            &path,
            &member.symbol_name,
            &member.name,
            &member.type_text,
            &member.is_optional,
            &member.is_readonly,
            &member.doc_comment,
            &member.line_start,
        ]);
    });
    rows.table(Table::TypeHeritage, &file.type_heritage, |row, heritage| {
        row.add(&[
            &path,
            &heritage.child_name,
            &Cell::Fixed(heritage.child_kind.as_str()),
            &heritage.child_line_start,
            &heritage.child_scope_local_id,
            &heritage.child_class_scope_id,
            &Cell::Fixed(heritage.relation.as_str()),
            &heritage.base_simple_name,
            &heritage.base_qualified_name,
            &Cell::Fixed(heritage.resolution_kind.as_str()),
            &heritage.type_args,
        ]);
    });
}

fn add_calls(rows: &mut Rows, path: Cell, file: &FileRows) {
    rows.table(Table::Calls, &file.calls, |row, call| {
        row.add(&[
            &path,
            &call.caller_name,
            &call.caller_scope,
            &call.callee_name,
            &call.line_start,
            &call.column_start,
            &call.column_end,
            &call.args_count,
            &call.is_method_call,
            &call.is_constructor_call,
            &call.is_optional_chain,
            &call.is_optional_member,
            &Cell::Fixed(call.provenance.as_str()),
            &call.this_class.map(|class| class.scope_id),
            &call.this_class.is_some_and(|class| class.is_static),
            &call.scope_local_id,
            &call.receiver_type.map(codemap_js::ValueType::to_json),
            &call.caller_symbol_index.map(|index| Cell::Id(Table::Symbols, index)),
        ]);
    });
}

fn add_dynamic_imports(rows: &mut Rows, path: Cell, imports: &[codemap_js::DynamicImportRow]) {
    rows.table(Table::DynamicImports, imports, |row, import| {
        row.add(&[
            &path,
            &import.line_start,
            &import.column_start,
            &Cell::Fixed(import.source_kind.as_str()),
            &import.source_text,
            &import.in_async_fn,
            &import.scope_local_id,
            &import.returned_to,
            &import.type_taken,
        ]);
    });
}

fn add_jsx(rows: &mut Rows, path: Cell, file: &FileRows) {
    // The local id of an element is its place in the list.
    rows.table(Table::JsxElements, &file.jsx_elements, |row, element| {
        row.add(&[
            &path,
            &element.component_name,
            &element.line_start,
            &element.line_end,
            &element.column_start,
            &element.column_end,
            &element.is_self_closing,
            &element.is_fragment,
            &element.namespace_prefix,
            &element.parent_local_id.map(|index| Cell::Id(Table::JsxElements, index)),
            &element.children_count,
            &element.is_lowercase,
        ]);
    });
    rows.table(Table::JsxAttributes, &file.jsx_attributes, |row, attribute| {
        row.add(&[
            &Cell::Id(Table::JsxElements, attribute.element_local_id),
            &attribute.name,
            &attribute.line,
            &attribute.column_start,
            &attribute.column_end,
            &Cell::Fixed(attribute.value_kind.as_str()),
            &attribute.value_text,
        ]);
    });
}

fn add_behavior(rows: &mut Rows, path: Cell, file: &FileRows) {
    rows.table(Table::AsyncCalls, &file.async_calls, |row, call| {
        row.add(&[
            &path,
            &call.caller_scope,
            &call.awaited_expression,
            &call.awaited_callee_name,
            &call.line_start,
            &call.column_start,
            &call.in_loop,
            &call.in_try,
            &call.scope_local_id,
        ]);
    });
    rows.table(Table::TryCatch, &file.try_catch_rows, |row, block| {
        row.add(&[
            &path,
            &block.containing_scope_local_id,
            &block.try_line_start,
            &block.try_line_end,
            &block.has_catch,
            &block.catch_param,
            &block.catch_rethrows,
            &block.catch_logs_only,
            &block.catch_is_empty,
            &block.has_finally,
        ]);
    });
    add_decorators(rows, path, &file.decorators, &file.symbols);
}

pub(crate) fn add_decorators(
    rows: &mut Rows,
    path: Cell,
    decorators: &[codemap_js::DecoratorRow],
    symbols: &[SymbolRow],
) {
    rows.table(Table::Decorators, decorators, |row, decorator| {
        let target = symbol_of(decorator, symbols);
        row.add(&[
            &path,
            &target.map(|index| Cell::Id(Table::Symbols, count(index))),
            &Cell::Fixed(decorator.target_kind.as_str()),
            &decorator.name,
            &decorator.line,
            &decorator.column_start,
            &decorator.args_text,
        ]);
    });
}

/// Something without a name has no symbol, for example a destructured parameter.
fn symbol_of(decorator: &DecoratorRow, symbols: &[SymbolRow]) -> Option<usize> {
    let kinds: &[SymbolKind] = match decorator.target_kind {
        DecoratorTarget::Class => &[SymbolKind::Class],
        DecoratorTarget::Method => &[SymbolKind::Method],
        DecoratorTarget::Property => &[SymbolKind::Property, SymbolKind::Method],
        DecoratorTarget::Accessor => &[SymbolKind::Getter, SymbolKind::Setter],
        DecoratorTarget::Parameter => &[SymbolKind::Param],
    };
    let name = decorator.target_name?;
    symbols.iter().position(|symbol| {
        symbol.line_start == decorator.target_line_start
            && symbol.name == name
            && kinds.contains(&symbol.kind)
    })
}
