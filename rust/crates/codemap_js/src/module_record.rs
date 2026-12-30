//! The `import` and `export` statements, which oxc lists while it parses.

use codemap_text::js;
use oxc::ast::ast::{Expression, Program, Statement};
use oxc::span::Span;
use oxc::syntax::module_record::{
    ExportEntry, ExportExportName, ExportImportName, ExportLocalName, ImportEntry,
    ImportImportName, ModuleRecord, NameSpan, RequestedModule,
};
use rustc_hash::FxHashSet;

use crate::context::{Context, columns};
use crate::rows::{
    ExportKind, ExportRow, ImportKind, ImportRow, ImportSpecifierRow, SpecifierKind,
};

/// One `import` statement.
struct Import<'a, 'm> {
    source: &'a str,
    module: &'m RequestedModule,
    entries: &'m [ImportEntry<'a>],
}

impl<'a> Context<'a> {
    pub(crate) fn push_module(&mut self, record: &ModuleRecord<'a>, program: &'a Program<'a>) {
        self.push_imports(record);
        let default_imports: FxHashSet<u32> = record
            .import_entries
            .iter()
            .filter(|entry| entry.import_name.is_default())
            .map(|entry| entry.local_name.span.start)
            .collect();
        let mut exports: Vec<_> = record
            .local_export_entries
            .iter()
            .chain(&record.indirect_export_entries)
            .chain(&record.star_export_entries)
            .collect();
        exports.sort_by_key(|entry| entry.statement_span.start);
        for entry in exports {
            self.note_exported_name(entry);
            let row = self.export_row(entry, &default_imports);
            self.rows.exports.push(row);
        }
        for statement in &program.body {
            if let Statement::TSExportAssignment(export) = statement
                && let Expression::Identifier(local) = &export.expression
            {
                let name = local.name.as_str();
                self.default_exported.insert(name);
                self.push_export_assignment(export.span.start, name, local.span);
            }
        }
    }

    fn push_imports(&mut self, record: &ModuleRecord<'a>) {
        let mut imports: Vec<_> = record
            .requested_modules
            .iter()
            .flat_map(|(source, modules)| modules.iter().map(|module| (source.as_str(), module)))
            .filter(|(_, module)| module.is_import)
            .collect();
        imports.sort_by_key(|(_, module)| module.statement_span.start);
        // Both lists are in the order of the text.
        let mut left = &record.import_entries[..];
        for (source, module) in imports {
            let at = module.statement_span;
            let first = left.partition_point(|entry| entry.statement_span.start < at.start);
            let after = left.partition_point(|entry| entry.statement_span.start <= at.start);
            let import = Import { source, module, entries: &left[first..after] };
            left = &left[after..];
            self.push_import(&import);
        }
    }

    fn push_import(&mut self, import: &Import<'a, '_>) {
        let import_index = codemap_text::count(self.rows.imports.len());
        let shown: Vec<_> = import.entries.iter().map(shown_specifier).collect();
        let specifiers = serde_json::to_string(&shown).expect("only strings");
        self.rows.imports.push(ImportRow {
            source: import.source,
            kind: ImportKind::Import,
            specifiers: self.keep(&specifiers),
            is_type_only: !import.entries.is_empty()
                && import.entries.iter().all(|entry| entry.is_type),
            line_number: self.lines.line(import.module.statement_span.start),
            line_end: Some(self.lines.line(import.module.statement_span.end)),
        });
        if import.entries.is_empty() {
            let (start, column_end) = columns(&self.lines, import.module.span);
            self.rows.import_specifiers.push(ImportSpecifierRow {
                source: import.source,
                line: start.line,
                column_start: start.column,
                column_end,
                imported_name: "",
                imported_line: None,
                imported_column: None,
                local_name: "",
                kind: SpecifierKind::SideEffect,
                is_type_only: false,
                import_index,
                specifier_column_start: Some(start.column),
                specifier_column_end: Some(column_end),
            });
        }
        for entry in import.entries {
            let row = self.specifier_row(import.source, entry, import_index);
            self.rows.import_specifiers.push(row);
        }
    }

    fn specifier_row(
        &self,
        source: &'a str,
        entry: &ImportEntry<'a>,
        import_index: u32,
    ) -> ImportSpecifierRow<'a> {
        let (start, column_end) = columns(&self.lines, entry.local_name.span);
        let (kind, imported_name, imported) = match &entry.import_name {
            ImportImportName::Name(name) => {
                (SpecifierKind::Named, name.name.as_str(), Some(name.span.start))
            }
            ImportImportName::NamespaceObject => (SpecifierKind::Namespace, "*", None),
            ImportImportName::Default(_) => (SpecifierKind::Default, "default", None),
        };
        let imported = imported.map(|at| self.lines.position(at));
        // On one line, the whole specifier can be edited at once.
        let specifier_column_start =
            imported.is_none_or(|imported| imported.line == start.line).then(|| {
                let first = imported.map_or(start.column, |imported| imported.column);
                let is_named = kind == SpecifierKind::Named;
                self.type_keyword_before(start.line, first)
                    .filter(|_| is_named && entry.is_type)
                    .unwrap_or(first)
            });
        ImportSpecifierRow {
            source,
            line: start.line,
            column_start: start.column,
            column_end,
            imported_name,
            imported_line: imported.map(|imported| imported.line),
            imported_column: imported.map(|imported| imported.column),
            local_name: entry.local_name.name.as_str(),
            kind,
            is_type_only: entry.is_type,
            import_index,
            specifier_column_start,
            specifier_column_end: specifier_column_start.map(|_| column_end),
        }
    }

    /// The column of `type` in `{ type Shop }`.
    fn type_keyword_before(&self, line: u32, column: u32) -> Option<u32> {
        let before = self.lines.before(self.source, line, column);
        let rest = js::trim_end(before).strip_suffix("type")?;
        let is_word = rest.bytes().next_back().is_some_and(js::is_word);
        (!is_word).then(|| js::utf16_len(rest))
    }

    fn note_exported_name(&mut self, entry: &ExportEntry<'a>) {
        let local = entry.local_name.name().map(|name| name.as_str());
        match &entry.export_name {
            ExportExportName::Default(_) => {
                self.default_exported.extend(local.filter(|name| !name.is_empty()));
                self.default_exported.insert("default");
            }
            ExportExportName::Name(name) if !name.name.is_empty() => {
                self.exported.insert(local.unwrap_or(name.name.as_str()));
            }
            _ => {}
        }
    }

    fn export_row(
        &self,
        entry: &ExportEntry<'a>,
        default_imports: &FxHashSet<u32>,
    ) -> ExportRow<'a> {
        let local = match &entry.local_name {
            ExportLocalName::Name(name) | ExportLocalName::Default(name) => Some(name),
            ExportLocalName::Null => None,
        };
        let local_name = local.map(|local| local.name.as_str());
        let name = match &entry.export_name {
            ExportExportName::Default(_) => "default",
            ExportExportName::Null => "*",
            ExportExportName::Name(name) => name.name.as_str(),
        };
        let (start, column_end) = if let Some(span) = entry.export_name.span() {
            columns(&self.lines, span)
        } else {
            let start = self.lines.position(entry.span.start);
            (start, start.column + js::utf16_len(name))
        };
        let imported = match &entry.import_name {
            ExportImportName::Name(name) => Some(name),
            _ => None,
        };
        let is_re_export = entry.module_request.is_some();
        // For a default import that is exported again, oxc points at the import.
        let is_default_import =
            imported.is_some_and(|imported| default_imports.contains(&imported.span.start));
        let re_export_imported_name = match imported {
            _ if !is_re_export => local_name.filter(|local| *local != name),
            Some(_) if is_default_import => Some("default"),
            imported => imported.map(|imported| imported.name.as_str()),
        };
        let written: Option<&NameSpan> = if is_re_export { imported } else { local };
        let written = written.map(|written| self.lines.position(written.span.start));
        ExportRow {
            name,
            kind: if is_re_export {
                ExportKind::ReExport
            } else if entry.is_type {
                ExportKind::Type
            } else {
                ExportKind::Value
            },
            is_default: entry.export_name.is_default(),
            re_export_source: entry.module_request.as_ref().map(|module| module.name.as_str()),
            re_export_imported_name,
            line_start: start.line,
            line_end: self.lines.line(entry.span.end),
            column_start: start.column,
            column_end,
            local_line: written.map(|written| written.line),
            local_column: written.map(|written| written.column),
            is_re_export,
            statement_line_start: is_re_export.then(|| self.lines.line(entry.statement_span.start)),
            is_type_only: entry.is_type,
        }
    }

    /// `export = Shop`
    fn push_export_assignment(&mut self, statement: u32, local_name: &'a str, local: Span) {
        let start = self.lines.position(statement);
        let local = self.lines.position(local.start);
        self.rows.exports.push(ExportRow {
            name: "default",
            kind: ExportKind::Value,
            is_default: true,
            re_export_source: None,
            re_export_imported_name: Some(local_name),
            line_start: start.line,
            line_end: start.line,
            column_start: start.column,
            column_end: start.column + js::utf16_len("export"),
            local_line: Some(local.line),
            local_column: Some(local.column),
            is_re_export: false,
            statement_line_start: None,
            is_type_only: false,
        });
    }
}

fn shown_specifier(entry: &ImportEntry<'_>) -> String {
    let local = entry.local_name.name.as_str();
    match &entry.import_name {
        ImportImportName::Default(_) => local.to_owned(),
        ImportImportName::NamespaceObject => format!("* as {local}"),
        ImportImportName::Name(name) if name.name == local => local.to_owned(),
        ImportImportName::Name(name) => format!("{} as {local}", name.name),
    }
}
