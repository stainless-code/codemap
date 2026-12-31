//! The facts as rows of the index.

use codemap_db::rows::{Cell, Rows, Table};
use codemap_text::count;

use crate::{Facts, Function, INTERNAL, ImportKind, Metrics, ParseError};

const NULL: Cell = Cell::Null;

fn id(table: Table, place: usize) -> Cell {
    Cell::Id(table, count(place))
}

impl Facts<'_> {
    /// Adds the rows of all tables but `files` and `markers`. `path` is the one of
    /// the file.
    pub fn add_to(&self, rows: &mut Rows, path: Cell) {
        add(rows, path, self);
    }

    /// Adds only those about its imports and its tests.
    pub fn add_imports_and_tests_to(&self, rows: &mut Rows, path: Cell) {
        add_imports_and_tests(rows, path, self);
    }
}

fn add(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::ParseErrors, &facts.errors, |row, error| {
        let ParseError { line, column, message, line_end } = error;
        row.add(&[&path, line, column, message, line_end]);
    });
    add_symbols(rows, path, facts);
    add_imports_and_tests(rows, path, facts);
    add_names(rows, path, facts);
    add_metrics(rows, path, facts);
    add_calls(rows, path, facts);
    add_behavior(rows, path, facts);
}

fn add_imports_and_tests(rows: &mut Rows, path: Cell, facts: &Facts) {
    add_imports(rows, path, facts);
    add_exports(rows, path, facts);
    add_dynamic_imports(rows, path, facts);
    add_tests(rows, path, facts);
    // Some say where Python looks for modules.
    rows.table(Table::RuntimeMarkers, &facts.runtime_markers, |row, marker| {
        let kind = Cell::Fixed(marker.kind);
        let (at, detail) = (marker.at, marker.detail.as_deref());
        row.add(&[&path, &kind, &at.line, &at.column, &marker.end, &detail, &marker.scope]);
    });
}

fn add_symbols(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::Symbols, &facts.symbols, |row, symbol| {
        let function = symbol.function.as_ref();
        let number = |read: fn(&Function) -> u32| function.map(read);
        let flag = |read: fn(&Function) -> bool| function.is_some_and(read);
        row.add(&[
            &path,
            &symbol.name,
            &Cell::Fixed(symbol.kind),
            &symbol.line_start,
            &symbol.line_end,
            &symbol.signature,
            &symbol.is_public,
            &false,
            &NULL,
            &symbol.doc,
            &symbol.value,
            &symbol.parent,
            &NULL,
            &number(|function| function.complexity),
            &number(|function| function.cognitive),
            &symbol.name_at.line,
            &symbol.name_at.column,
            &symbol.name_end,
            &symbol.scope,
            &function.map(|_| symbol.line_end - symbol.line_start + 1),
            &number(|function| count(function.params)),
            &number(|function| function.nesting),
            &function.map_or(symbol.return_type, |function| function.return_type),
            &flag(|function| function.is_async),
            &flag(|function| function.is_generator),
            &function.and_then(|function| function.body_hash.as_ref()),
            &symbol.class_scope,
            &symbol.value_type,
            &NULL,
        ]);
    });
}

fn add_imports(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::Imports, &facts.imports, |row, import| {
        let kind = Cell::Fixed(match import.kind {
            ImportKind::Import => "import",
            ImportKind::Lazy => "lazy",
            ImportKind::Mod => "mod",
        });
        let (start, end) = (import.line_start, import.line_end);
        row.add(&[
            &path,
            &&*import.source,
            &kind,
            &import.names,
            &import.is_type_only,
            &start,
            &end,
            &import.target,
        ]);
    });
    rows.table(Table::Dependencies, &facts.dependencies, |row, (target, kind)| {
        row.add(&[&path, target, &Cell::Fixed(kind)]);
    });
    rows.table(Table::ImportSpecifiers, &facts.names, |row, name| {
        let import = &facts.imports[name.import];
        row.add(&[
            &path,
            &id(Table::Imports, name.import),
            &&*import.source,
            &name.at.line,
            &name.at.column,
            &name.end,
            &name.name,
            &name.name_at.line,
            &name.name_at.column,
            &name.local,
            &Cell::Fixed(name.kind),
            &import.is_type_only,
            &name.name_at.column,
            &name.name_end,
        ]);
    });
}

fn add_names(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::Scopes, facts.scopes.iter().enumerate(), |row, (local_id, scope)| {
        row.add(&[
            &path,
            &count(local_id),
            &Cell::Fixed(scope.kind),
            &scope.parent,
            &scope.line_start,
            &scope.line_end,
            &scope.owner,
        ]);
    });
    rows.table(Table::References, &facts.references, |row, reference| {
        row.add(&[
            &path,
            &reference.name,
            &reference.at.line,
            &reference.at.column,
            &reference.end,
            &Cell::Fixed(reference.kind),
            &reference.scope,
            &reference.is_write,
            &false,
            &false,
            &NULL,
            &reference.is_qualifier,
            &reference.taken.map(|name| serde_json::json!([name]).to_string()),
            &reference.receiver,
        ]);
    });
}

fn add_exports(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::Exports, &facts.exports, |row, export| {
        let source = export.source.as_deref();
        row.add(&[
            &path,
            &export.name,
            &Cell::Fixed(export.kind),
            &false,
            &source,
            &export.imported,
            &export.at.line,
            &export.at.line,
            &export.at.column,
            &export.end,
            &export.at.line,
            &export.at.column,
            &source.is_some(),
            &export.at.line,
            &export.is_type_only,
        ]);
    });
}

fn add_metrics(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::FileMetrics, [&facts.metrics], |row, Metrics { total, blank, comment }| {
        let of_kind =
            |kind: &str| count(facts.symbols.iter().filter(|one| one.kind == kind).count());
        row.add(&[
            &path,
            total,
            &(total - blank - comment),
            blank,
            comment,
            &0_u32,
            &of_kind("const"),
            &of_kind("var"),
            &of_kind("function"),
            &0_u32,
            &(of_kind("class") + of_kind("struct")),
            &of_kind("interface"),
            &count(facts.exports.iter().filter(|one| one.kind != INTERNAL).count()),
        ]);
    });
    rows.table(Table::FunctionParams, &facts.params, |row, param| {
        row.add(&[
            &path,
            &param.function,
            &Cell::Fixed(param.function_kind),
            &count(param.position),
            &param.name,
            &param.annotation,
            &param.default,
            &param.is_rest,
            &param.default.is_some(),
            &param.at.line,
            &param.at.column,
            &param.end,
        ]);
    });
}

fn add_tests(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::TestSuites, &facts.suites, |row, suite| {
        row.add(&[
            &path,
            &suite.name,
            &Cell::Fixed(if suite.is_class { "describe" } else { "test" }),
            &suite.line_start,
            &suite.line_end,
            &suite.parent.map(|parent| id(Table::TestSuites, parent)),
            &suite.is_skipped,
            &false,
            &false,
            &suite.is_conditional,
            &Cell::Fixed(suite.framework),
        ]);
    });
}

fn add_calls(rows: &mut Rows, path: Cell, facts: &Facts) {
    let bases = facts.bases.iter().map(|base| {
        let class = &facts.symbols[base.class];
        let body = class.class_scope.unwrap_or(0);
        let child = (class.name, class.kind, class.line_start, class.scope, body);
        (child, "extends", base.name, base.qualified, base.type_args)
    });
    let implementations = facts.implementations.iter().map(|one| {
        let kind = one.symbol.map_or("impl", |symbol| facts.symbols[symbol].kind);
        let child = (one.name, kind, one.line, one.scope, one.class_scope);
        (child, "implements", one.base, one.qualified, one.type_args)
    });
    let all = bases.chain(implementations);
    rows.table(Table::TypeHeritage, all, |row, (child, relation, base, qualified, type_args)| {
        let (name, kind, line, scope, body) = child;
        let is_qualified = qualified.is_some();
        row.add(&[
            &path,
            &name,
            &Cell::Fixed(kind),
            &line,
            &scope,
            &body,
            &Cell::Fixed(relation),
            &base,
            &qualified,
            &Cell::Fixed(if is_qualified { "qualified-unresolved" } else { "unresolved" }),
            &type_args,
        ]);
    });
    rows.table(Table::Calls, &facts.calls, |row, call| {
        row.add(&[
            &path,
            &call.caller_name,
            &call.caller_path,
            &call.callee,
            &call.at.line,
            &call.at.column,
            &call.end,
            &call.args.map(count),
            &call.is_method,
            // A call of a class looks like one of a function.
            &false,
            &false,
            &false,
            &Cell::Fixed(if call.is_fixture { "fixture" } else { "ast" }),
            &call.own_class,
            &false,
            &call.scope,
            &call.receiver,
            &call.caller.map(|symbol| id(Table::Symbols, symbol)),
        ]);
    });
}

fn add_behavior(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::AsyncCalls, &facts.awaits, |row, waiting| {
        row.add(&[
            &path,
            &waiting.caller_path,
            &waiting.expression,
            &waiting.callee,
            &waiting.at.line,
            &waiting.at.column,
            &waiting.in_loop,
            &waiting.in_try,
            &waiting.scope,
        ]);
    });
    rows.table(Table::TryCatch, &facts.tries, |row, block| {
        row.add(&[
            &path,
            &block.scope,
            &block.line_start,
            &block.line_end,
            &block.has_except,
            &block.name,
            &block.raises_again,
            &block.only_logs,
            &block.is_empty,
            &block.has_finally,
        ]);
    });
    rows.table(Table::Decorators, &facts.decorators, |row, decorator| {
        row.add(&[
            &path,
            &id(Table::Symbols, decorator.symbol),
            &Cell::Fixed(decorator.target_kind),
            &decorator.name,
            &decorator.at.line,
            &decorator.at.column,
            &decorator.args,
        ]);
    });
}

fn add_dynamic_imports(rows: &mut Rows, path: Cell, facts: &Facts) {
    rows.table(Table::DynamicImports, &facts.dynamic_imports, |row, import| {
        row.add(&[
            &path,
            &import.at.line,
            &import.at.column,
            &Cell::Fixed(import.kind),
            &&*import.source,
            &import.in_async,
            &import.scope,
            &NULL,
            &NULL,
        ]);
    });
}
