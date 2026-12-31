//! What one file holds, as rows for all tables, in one piece of memory: one
//! thread fills it, and another one stores it.

use codemap_text::count;

macro_rules! tables {
    ($($table:ident = $name:literal, $columns:literal;)+) => {
        /// A table that the rows of single files go to.
        ///
        /// Columns that only linking can fill are missing, for example
        /// `imports.resolved_path`. They are stored as NULL.
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Table { $($table,)+ }

        impl Table {
            pub(crate) const ALL: &[Self] = &[$(Self::$table,)+];

            pub(crate) const fn name(self) -> &'static str {
                match self { $(Self::$table => $name,)+ }
            }

            /// As in SQL, with commas between them.
            pub(crate) const fn columns(self) -> &'static str {
                match self { $(Self::$table => $columns,)+ }
            }

            /// Whether its rows have the number of their file, see `file_numbers.sql`.
            fn has_numbers(self) -> bool {
                self.columns().starts_with("file,")
            }
        }
    };
}

tables! {
    Files = "files", "path, content_hash, size, line_count, language, last_modified, \
        indexed_at, has_side_effects";
    ParseErrors = "parse_errors", "file_path, line, column, message, line_end";
    Markers = "markers", "file_path, line_number, kind, content, column_start, column_end";
    Suppressions = "suppressions", "file_path, line_number, recipe_id";
    CssVariables = "css_variables", "file_path, name, value, scope, line_number";
    CssClasses = "css_classes", "file_path, name, is_module, line_number";
    CssKeyframes = "css_keyframes", "file_path, name, line_number";
    Symbols = "symbols", "file_path, name, kind, line_start, line_end, signature, is_exported, \
        is_default_export, members, doc_comment, value, parent_name, visibility, complexity, \
        cognitive_complexity, name_line, name_column_start, name_column_end, scope_local_id, \
        body_line_count, param_count, nesting_depth, return_type, is_async, is_generator, \
        body_hash, class_scope_id, value_type, object_path";
    Imports = "imports", "file_path, source, kind, specifiers, is_type_only, line_number, line_end, \
        resolved_path";
    Dependencies = "dependencies", "from_path, to_path, kind";
    ImportSpecifiers = "import_specifiers", "file_path, import_id, source, line, column_start, \
        column_end, imported_name, imported_line, imported_column, local_name, kind, \
        is_type_only, specifier_column_start, specifier_column_end";
    Scopes = "scopes", "file_path, local_id, kind, parent_local_id, line_start, line_end, \
        owner_symbol_name";
    References = "references", "file, name, line_start, column_start, column_end, kind, \
        scope_local_id, is_write, is_optional_member, is_shorthand, unindexed_scope_local_id, \
        is_qualifier, taken_members, receiver_type";
    FileMetrics = "file_metrics", "file_path, total_lines, code_lines, blank_lines, \
        comment_lines, let_count, const_count, var_count, function_count, arrow_count, \
        class_count, interface_count, export_count";
    FunctionParams = "function_params", "file_path, owner_name, owner_kind, position, name, \
        type_text, default_text, is_rest, is_optional, line_start, column_start, column_end";
    RuntimeMarkers = "runtime_markers", "file_path, kind, line_start, column_start, column_end, \
        detail, scope_local_id";
    TestSuites = "test_suites", "file_path, name, kind, line_start, line_end, parent_suite_id, \
        is_skipped, is_only, is_todo, is_conditional, framework";
    Exports = "exports", "file_path, name, kind, is_default, re_export_source, \
        re_export_imported_name, line_start, line_end, column_start, column_end, local_line, \
        local_column, is_re_export, statement_line_start, is_type_only";
    Components = "components", "file_path, name, props_type, hooks_used, is_default_export";
    TypeMembers = "type_members", "file_path, symbol_name, name, type, is_optional, is_readonly, \
        doc_comment, line_start";
    TypeHeritage = "type_heritage", "child_file_path, child_name, child_kind, child_line_start, \
        child_scope_local_id, child_class_scope_id, relation, base_simple_name, \
        base_qualified_name, resolution_kind, type_args";
    Calls = "calls", "file, caller_name, caller_scope, callee_name, line_start, \
        column_start, column_end, args_count, is_method_call, is_constructor_call, \
        is_optional_chain, is_optional_member, provenance, this_class_scope_id, this_is_static, \
        scope_local_id, receiver_type, caller_symbol_id";
    DynamicImports = "dynamic_imports", "file_path, line_start, column_start, source_kind, \
        source_text, in_async_fn, scope_local_id, returned_to, type_taken";
    FileLoads = "file_loads", "file_path, kind, name, target, condition, line_start";
    JsxElements = "jsx_elements", "file_path, component_name, line_start, line_end, \
        column_start, column_end, is_self_closing, is_fragment, namespace_prefix, \
        parent_element_id, children_count, is_lowercase";
    JsxAttributes = "jsx_attributes", "element_id, name, line, column_start, column_end, \
        value_kind, value_text";
    AsyncCalls = "async_calls", "file_path, caller_scope, awaited_expression, \
        awaited_callee_name, line_start, column_start, in_loop, in_try, scope_local_id";
    TryCatch = "try_catch", "file_path, containing_scope_local_id, try_line_start, \
        try_line_end, has_catch, catch_param, catch_rethrows, catch_logs_only, catch_is_empty, \
        has_finally";
    Decorators = "decorators", "file_path, target_symbol_id, target_kind, name, line, \
        column_start, args_text";
}

#[derive(Clone, Copy, Debug)]
pub enum Cell {
    Null,
    Number(i64),
    Fixed(&'static str),
    /// From where to where it goes in the texts of its [`Rows`].
    Text(u32, u32),
    /// The number of the file that has the rows.
    File,
    /// The id of a row of the same file, by its place among those of its table.
    Id(Table, u32),
}

#[derive(Debug, Default)]
pub struct Rows {
    pub(crate) texts: String,
    pub(crate) cells: Vec<Cell>,
    /// Each table with the end of its cells, in the order of storing.
    pub(crate) tables: Vec<(Table, usize)>,
}

impl Rows {
    /// A text that many rows have, for example the path of the file.
    pub fn text(&mut self, text: &str) -> Cell {
        text.cell(&mut self.texts)
    }

    /// Adds the rows of a table. `cells` adds the values of one, in the order of
    /// the columns. Where the table has a number for the file, its path is fine.
    /// What an [`Cell::Id`] stands for has to be added before.
    pub fn table<T>(
        &mut self,
        table: Table,
        rows: impl IntoIterator<Item = T>,
        cells: impl Fn(&mut Row, T),
    ) {
        let width = table.columns().split(',').count();
        for row in rows {
            let start = self.cells.len();
            cells(&mut Row { texts: &mut self.texts, cells: &mut self.cells }, row);
            assert_eq!(self.cells.len() - start, width, "one value for each column of {table:?}");
            if table.has_numbers() {
                self.cells[start] = Cell::File;
            }
        }
        self.tables.push((table, self.cells.len()));
    }
}

impl Rows {
    /// The values of each row of a table.
    pub(crate) fn cells_of(&self, table: Table) -> impl Iterator<Item = &[Cell]> {
        let mut start = 0;
        let mut cells: &[Cell] = &[];
        for &(other, end) in &self.tables {
            if other == table {
                cells = &self.cells[start..end];
            }
            start = end;
        }
        cells.chunks_exact(table.columns().split(',').count())
    }

    /// The rows of a table with the values of these columns.
    pub fn read<const N: usize>(
        &self,
        table: Table,
        columns: [&str; N],
    ) -> impl Iterator<Item = [Read<'_>; N]> {
        let names: Vec<&str> = table.columns().split(',').map(str::trim_ascii).collect();
        let places = columns.map(|column| {
            names.iter().position(|name| *name == column).expect("a column of the table")
        });
        self.cells_of(table)
            .map(move |row| places.map(|place| Read { cell: row[place], texts: &self.texts }))
    }
}

/// A value of a stored row.
#[derive(Clone, Copy, Debug)]
pub struct Read<'a> {
    cell: Cell,
    texts: &'a str,
}

impl<'a> Read<'a> {
    pub fn text(self) -> Option<&'a str> {
        match self.cell {
            Cell::Fixed(text) => Some(text),
            Cell::Text(start, end) => Some(&self.texts[start as usize..end as usize]),
            Cell::Null | Cell::Number(_) | Cell::File | Cell::Id(..) => None,
        }
    }

    pub fn number(self) -> Option<i64> {
        match self.cell {
            Cell::Number(number) => Some(number),
            Cell::Null | Cell::Fixed(_) | Cell::Text(..) | Cell::File | Cell::Id(..) => None,
        }
    }
}

/// Where the values of one row go.
pub struct Row<'a> {
    texts: &'a mut String,
    cells: &'a mut Vec<Cell>,
}

impl Row<'_> {
    pub fn add(&mut self, values: &[&dyn Value]) {
        self.cells.extend(values.iter().map(|value| value.cell(self.texts)));
    }
}

pub trait Value {
    fn cell(&self, texts: &mut String) -> Cell;
}

impl Value for Cell {
    fn cell(&self, _: &mut String) -> Cell {
        *self
    }
}

impl Value for str {
    fn cell(&self, texts: &mut String) -> Cell {
        let start = count(texts.len());
        texts.push_str(self);
        Cell::Text(start, count(texts.len()))
    }
}

impl Value for String {
    fn cell(&self, texts: &mut String) -> Cell {
        self.as_str().cell(texts)
    }
}

impl<T: Value + ?Sized> Value for &T {
    fn cell(&self, texts: &mut String) -> Cell {
        (**self).cell(texts)
    }
}

impl<T: Value> Value for Option<T> {
    fn cell(&self, texts: &mut String) -> Cell {
        self.as_ref().map_or(Cell::Null, |value| value.cell(texts))
    }
}

macro_rules! numbers {
    ($($number:ty)+) => {
        $(impl Value for $number {
            fn cell(&self, _: &mut String) -> Cell {
                Cell::Number((*self).into())
            }
        })+
    };
}

numbers!(bool u32 i64);
