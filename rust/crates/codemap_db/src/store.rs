use rusqlite::Connection;

use crate::insert::Insert;
use crate::rows::{Decorator, DecoratorTarget, FileRow, ParseError, ScriptRows, Symbol};

/// Writes what single files hold. Create one for all files: it keeps the
/// prepared statements.
pub struct FileStore<'db> {
    files: Insert<'db>,
    parse_errors: Insert<'db>,
    symbols: Insert<'db>,
    imports: Insert<'db>,
    import_specifiers: Insert<'db>,
    scopes: Insert<'db>,
    references: Insert<'db>,
    file_metrics: Insert<'db>,
    function_params: Insert<'db>,
    runtime_markers: Insert<'db>,
    test_suites: Insert<'db>,
    exports: Insert<'db>,
    components: Insert<'db>,
    type_members: Insert<'db>,
    type_heritage: Insert<'db>,
    calls: Insert<'db>,
    dynamic_imports: Insert<'db>,
    jsx_elements: Insert<'db>,
    jsx_attributes: Insert<'db>,
    async_calls: Insert<'db>,
    try_catch: Insert<'db>,
    decorators: Insert<'db>,
}

impl<'db> FileStore<'db> {
    #[expect(clippy::too_many_lines, reason = "one entry for each table")]
    pub fn new(db: &'db Connection) -> rusqlite::Result<Self> {
        Ok(Self {
            files: Insert::new(
                db,
                "files",
                "path, content_hash, size, line_count, language, last_modified, indexed_at, \
                 has_side_effects",
            )?,
            parse_errors: Insert::new(db, "parse_errors", "file_path, line, column, message")?,
            symbols: Insert::new(
                db,
                "symbols",
                "file_path, name, kind, line_start, line_end, signature, is_exported, \
                 is_default_export, members, doc_comment, value, parent_name, visibility, \
                 complexity, cognitive_complexity, name_line, name_column_start, \
                 name_column_end, scope_local_id, body_line_count, param_count, \
                 nesting_depth, return_type, is_async, is_generator, body_hash, \
                 class_scope_id, value_type, object_path",
            )?,
            imports: Insert::new(
                db,
                "imports",
                "file_path, source, kind, specifiers, is_type_only, line_number, line_end",
            )?,
            import_specifiers: Insert::new(
                db,
                "import_specifiers",
                "file_path, import_id, source, line, column_start, column_end, \
                 imported_name, imported_line, imported_column, local_name, kind, \
                 is_type_only, specifier_column_start, specifier_column_end",
            )?,
            scopes: Insert::new(
                db,
                "scopes",
                "file_path, local_id, kind, parent_local_id, line_start, line_end, \
                 owner_symbol_name",
            )?,
            references: Insert::new(
                db,
                "references",
                "file_path, name, line_start, column_start, column_end, kind, \
                 scope_local_id, is_write, is_optional_member, is_shorthand, \
                 unindexed_scope_local_id, is_qualifier, taken_members",
            )?,
            file_metrics: Insert::new(
                db,
                "file_metrics",
                "file_path, total_lines, code_lines, blank_lines, comment_lines, let_count, \
                 const_count, var_count, function_count, arrow_count, class_count, \
                 interface_count, export_count",
            )?,
            function_params: Insert::new(
                db,
                "function_params",
                "file_path, owner_name, owner_kind, position, name, type_text, default_text, \
                 is_rest, is_optional, line_start, column_start, column_end",
            )?,
            runtime_markers: Insert::new(
                db,
                "runtime_markers",
                "file_path, kind, line_start, column_start, column_end, detail, \
                 scope_local_id",
            )?,
            test_suites: Insert::new(
                db,
                "test_suites",
                "file_path, name, kind, line_start, line_end, parent_suite_id, is_skipped, \
                 is_only, is_todo, is_conditional, framework",
            )?,
            exports: Insert::new(
                db,
                "exports",
                "file_path, name, kind, is_default, re_export_source, \
                 re_export_imported_name, line_start, line_end, column_start, column_end, \
                 local_line, local_column, is_re_export, statement_line_start, is_type_only",
            )?,
            components: Insert::new(
                db,
                "components",
                "file_path, name, props_type, hooks_used, is_default_export",
            )?,
            type_members: Insert::new(
                db,
                "type_members",
                "file_path, symbol_name, name, type, is_optional, is_readonly, doc_comment, \
                 line_start",
            )?,
            type_heritage: Insert::new(
                db,
                "type_heritage",
                "child_file_path, child_name, child_kind, child_line_start, \
                 child_scope_local_id, child_class_scope_id, relation, base_simple_name, \
                 base_qualified_name, resolution_kind, type_args",
            )?,
            calls: Insert::new(
                db,
                "calls",
                "file_path, caller_name, caller_scope, callee_name, line_start, \
                 column_start, column_end, args_count, is_method_call, is_constructor_call, \
                 is_optional_chain, is_optional_member, provenance, this_class_scope_id, \
                 this_is_static, scope_local_id, receiver_type, caller_symbol_id",
            )?,
            dynamic_imports: Insert::new(
                db,
                "dynamic_imports",
                "file_path, line_start, column_start, source_kind, source_text, in_async_fn, \
                 scope_local_id, returned_to, type_taken",
            )?,
            jsx_elements: Insert::new(
                db,
                "jsx_elements",
                "file_path, component_name, line_start, line_end, column_start, column_end, \
                 is_self_closing, is_fragment, namespace_prefix, parent_element_id, \
                 children_count, is_lowercase",
            )?,
            jsx_attributes: Insert::new(
                db,
                "jsx_attributes",
                "element_id, name, line, column_start, column_end, value_kind, value_text",
            )?,
            async_calls: Insert::new(
                db,
                "async_calls",
                "file_path, caller_scope, awaited_expression, awaited_callee_name, \
                 line_start, column_start, in_loop, in_try, scope_local_id",
            )?,
            try_catch: Insert::new(
                db,
                "try_catch",
                "file_path, containing_scope_local_id, try_line_start, try_line_end, \
                 has_catch, catch_param, catch_rethrows, catch_logs_only, catch_is_empty, \
                 has_finally",
            )?,
            decorators: Insert::new(
                db,
                "decorators",
                "file_path, target_symbol_id, target_kind, name, line, column_start, \
                 args_text",
            )?,
        })
    }

    /// Goes before all other rows of the file.
    pub fn file(&mut self, file: &FileRow) -> rusqlite::Result<()> {
        self.files.row(|out| {
            out.add(&[
                &file.path,
                &file.content_hash,
                &file.size,
                &file.line_count,
                &file.language,
                &file.last_modified,
                &file.indexed_at,
                &file.has_side_effects,
            ])
        })
    }

    pub fn parse_errors(&mut self, path: &str, errors: &[ParseError]) -> rusqlite::Result<()> {
        self.parse_errors.rows(errors, |out, error| {
            out.add(&[&path, &error.line, &error.column, &error.message])
        })
    }

    pub fn script(&mut self, path: &str, rows: &ScriptRows) -> rusqlite::Result<()> {
        let first_symbol = self.symbols.next_id();
        self.symbols(path, &rows.symbols)?;
        self.imports(path, rows)?;
        self.names(path, rows)?;
        self.exports(path, rows)?;
        self.types(path, rows)?;
        self.calls(path, rows, first_symbol)?;
        self.jsx(path, rows)?;
        self.functions(path, rows)?;
        self.decorators.rows(&rows.decorators, |out, decorator| {
            let target = symbol_of(decorator, &rows.symbols).map(|index| id(first_symbol, index));
            out.add(&[
                &path,
                &target,
                &decorator.target_kind,
                &decorator.name,
                &decorator.line,
                &decorator.column_start,
                &decorator.args_text,
            ])
        })
    }

    fn symbols(&mut self, path: &str, symbols: &[Symbol]) -> rusqlite::Result<()> {
        self.symbols.rows(symbols, |out, symbol| {
            out.add(&[
                &path,
                &symbol.name,
                &symbol.kind,
                &symbol.line_start,
                &symbol.line_end,
                &symbol.signature,
                &symbol.is_exported,
                &symbol.is_default_export,
                &symbol.members,
                &symbol.doc_comment,
                &symbol.value,
                &symbol.parent_name,
                &symbol.visibility,
                &symbol.complexity,
                &symbol.cognitive_complexity,
                &symbol.name_line,
                &symbol.name_column_start,
                &symbol.name_column_end,
                &symbol.scope_local_id,
                &symbol.body_line_count,
                &symbol.param_count,
                &symbol.nesting_depth,
                &symbol.return_type,
                &symbol.is_async,
                &symbol.is_generator,
                &symbol.body_hash,
                &symbol.class_scope_id,
                &symbol.value_type,
                &symbol.object_path,
            ])
        })
    }

    fn imports(&mut self, path: &str, rows: &ScriptRows) -> rusqlite::Result<()> {
        let first_import = self.imports.next_id();
        self.imports.rows(&rows.imports, |out, import| {
            out.add(&[
                &path,
                &import.source,
                &import.kind,
                &import.specifiers,
                &import.is_type_only,
                &import.line_number,
                &import.line_end,
            ])
        })?;
        self.import_specifiers.rows(&rows.import_specifiers, |out, specifier| {
            let import =
                rows.imports.get(specifier.import).map(|_| id(first_import, specifier.import));
            out.add(&[
                &path,
                &import,
                &specifier.source,
                &specifier.line,
                &specifier.column_start,
                &specifier.column_end,
                &specifier.imported_name,
                &specifier.imported_line,
                &specifier.imported_column,
                &specifier.local_name,
                &specifier.kind,
                &specifier.is_type_only,
                &specifier.specifier_column_start,
                &specifier.specifier_column_end,
            ])
        })?;
        self.dynamic_imports.rows(&rows.dynamic_imports, |out, import| {
            out.add(&[
                &path,
                &import.line_start,
                &import.column_start,
                &import.source_kind,
                &import.source_text,
                &import.in_async_fn,
                &import.scope_local_id,
                &import.returned_to,
                &import.type_taken,
            ])
        })
    }

    fn names(&mut self, path: &str, rows: &ScriptRows) -> rusqlite::Result<()> {
        self.scopes.rows(&rows.scopes, |out, scope| {
            out.add(&[
                &path,
                &scope.local_id,
                &scope.kind,
                &scope.parent_local_id,
                &scope.line_start,
                &scope.line_end,
                &scope.owner_symbol_name,
            ])
        })?;
        self.references.rows(&rows.references, |out, reference| {
            out.add(&[
                &path,
                &reference.name,
                &reference.line_start,
                &reference.column_start,
                &reference.column_end,
                &reference.kind,
                &reference.scope_local_id,
                &reference.is_write,
                &reference.is_optional_member,
                &reference.is_shorthand,
                &reference.unindexed_scope_local_id,
                &reference.is_qualifier,
                &reference.taken_members,
            ])
        })
    }

    fn exports(&mut self, path: &str, rows: &ScriptRows) -> rusqlite::Result<()> {
        self.exports.rows(&rows.exports, |out, export| {
            out.add(&[
                &path,
                &export.name,
                &export.kind,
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
            ])
        })?;
        self.components.rows(&rows.components, |out, component| {
            out.add(&[
                &path,
                &component.name,
                &component.props_type,
                &component.hooks_used,
                &component.is_default_export,
            ])
        })
    }

    fn types(&mut self, path: &str, rows: &ScriptRows) -> rusqlite::Result<()> {
        self.type_members.rows(&rows.type_members, |out, member| {
            out.add(&[
                &path,
                &member.symbol_name,
                &member.name,
                &member.r#type,
                &member.is_optional,
                &member.is_readonly,
                &member.doc_comment,
                &member.line_start,
            ])
        })?;
        self.type_heritage.rows(&rows.type_heritage, |out, heritage| {
            out.add(&[
                &path,
                &heritage.child_name,
                &heritage.child_kind,
                &heritage.child_line_start,
                &heritage.child_scope_local_id,
                &heritage.child_class_scope_id,
                &heritage.relation,
                &heritage.base_simple_name,
                &heritage.base_qualified_name,
                &heritage.resolution_kind,
                &heritage.type_args,
            ])
        })
    }

    fn calls(&mut self, path: &str, rows: &ScriptRows, first_symbol: i64) -> rusqlite::Result<()> {
        self.calls.rows(&rows.calls, |out, call| {
            out.add(&[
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
                &call.provenance,
                &call.this_class.map(|class| class.scope_id),
                &call.this_class.is_some_and(|class| class.is_static),
                &call.scope_local_id,
                &call.receiver_type,
                &call.caller.map(|index| id(first_symbol, index)),
            ])
        })?;
        self.async_calls.rows(&rows.async_calls, |out, call| {
            out.add(&[
                &path,
                &call.caller_scope,
                &call.awaited_expression,
                &call.awaited_callee_name,
                &call.line_start,
                &call.column_start,
                &call.in_loop,
                &call.in_try,
                &call.scope_local_id,
            ])
        })
    }

    fn jsx(&mut self, path: &str, rows: &ScriptRows) -> rusqlite::Result<()> {
        let first_element = self.jsx_elements.next_id();
        self.jsx_elements.rows(&rows.jsx_elements, |out, element| {
            out.add(&[
                &path,
                &element.component_name,
                &element.line_start,
                &element.line_end,
                &element.column_start,
                &element.column_end,
                &element.is_self_closing,
                &element.is_fragment,
                &element.namespace_prefix,
                &element.parent.map(|index| id(first_element, index)),
                &element.children_count,
                &element.is_lowercase,
            ])
        })?;
        self.jsx_attributes.rows(&rows.jsx_attributes, |out, attribute| {
            out.add(&[
                &id(first_element, attribute.element),
                &attribute.name,
                &attribute.line,
                &attribute.column_start,
                &attribute.column_end,
                &attribute.value_kind,
                &attribute.value_text,
            ])
        })
    }

    fn functions(&mut self, path: &str, rows: &ScriptRows) -> rusqlite::Result<()> {
        self.file_metrics.rows(rows.metrics.as_slice(), |out, metrics| {
            out.add(&[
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
            ])
        })?;
        self.function_params.rows(&rows.function_params, |out, param| {
            out.add(&[
                &path,
                &param.owner_name,
                &param.owner_kind,
                &param.position,
                &param.name,
                &param.type_text,
                &param.default_text,
                &param.is_rest,
                &param.is_optional,
                &param.line_start,
                &param.column_start,
                &param.column_end,
            ])
        })?;
        self.runtime_markers.rows(&rows.runtime_markers, |out, marker| {
            out.add(&[
                &path,
                &marker.kind,
                &marker.line_start,
                &marker.column_start,
                &marker.column_end,
                &marker.detail,
                &marker.scope_local_id,
            ])
        })?;
        let first_suite = self.test_suites.next_id();
        self.test_suites.rows(&rows.test_suites, |out, suite| {
            out.add(&[
                &path,
                &suite.name,
                &suite.kind,
                &suite.line_start,
                &suite.line_end,
                &suite.parent.map(|index| id(first_suite, index)),
                &suite.is_skipped,
                &suite.is_only,
                &suite.is_todo,
                &suite.is_conditional,
                &suite.framework,
            ])
        })?;
        self.try_catch.rows(&rows.try_catch, |out, block| {
            out.add(&[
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
            ])
        })
    }
}

fn id(first: i64, index: usize) -> i64 {
    first + i64::try_from(index).expect("a file has fewer rows than an id can count")
}

fn symbol_of(decorator: &Decorator, symbols: &[Symbol]) -> Option<usize> {
    let kinds: &[&str] = match decorator.target_kind {
        "class" => &["class"],
        "method" => &["method"],
        "property" => &["property", "method"],
        "accessor" => &["getter", "setter"],
        "parameter" => &["param"],
        _ => &[],
    };
    let (on_line, named) = match &decorator.target {
        DecoratorTarget::OnLine(line) => (*line, None),
        DecoratorTarget::Named { line, name } => (*line, Some(name)),
        DecoratorTarget::NotASymbol => return None,
    };
    symbols.iter().position(|symbol| {
        symbol.line_start == on_line
            && named.is_none_or(|name| *name == symbol.name)
            && kinds.contains(&symbol.kind)
    })
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::rows::{JsxElement, TestSuite};

    fn element(parent: Option<usize>) -> JsxElement {
        JsxElement {
            component_name: "Box".to_owned(),
            line_start: 1,
            line_end: 1,
            column_start: 0,
            column_end: 5,
            is_self_closing: true,
            is_fragment: false,
            namespace_prefix: None,
            parent,
            children_count: 0,
            is_lowercase: false,
        }
    }

    fn suite(parent: Option<usize>) -> TestSuite {
        TestSuite {
            name: "adds".to_owned(),
            kind: "test",
            line_start: 1,
            line_end: 1,
            parent,
            is_skipped: false,
            is_only: false,
            is_todo: false,
            is_conditional: false,
            framework: "vitest",
        }
    }

    #[test]
    fn links_inside_of_a_file_count_from_its_first_row() {
        let db = Connection::open_in_memory().unwrap();
        crate::create_tables(&db).unwrap();
        let mut store = FileStore::new(&db).unwrap();
        let rows = ScriptRows {
            jsx_elements: vec![element(None), element(Some(0))],
            test_suites: vec![suite(None), suite(Some(0))],
            ..ScriptRows::default()
        };

        for path in ["a.tsx", "b.tsx"] {
            store
                .file(&FileRow {
                    path: path.to_owned(),
                    content_hash: String::new(),
                    size: 0,
                    line_count: 1,
                    language: "tsx",
                    last_modified: 0,
                    indexed_at: 0,
                    has_side_effects: false,
                })
                .unwrap();
            store.script(path, &rows).unwrap();
        }

        let parents: String = db
            .query_row(
                "SELECT group_concat(id || ' in ' || parent, ', ') FROM (
                   SELECT id, parent_element_id AS parent FROM jsx_elements
                   UNION ALL SELECT id, parent_suite_id FROM test_suites
                 ) WHERE parent IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(parents, "2 in 1, 4 in 3, 2 in 1, 4 in 3");
    }
}
