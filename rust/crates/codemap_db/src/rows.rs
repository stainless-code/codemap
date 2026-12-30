//! What one file holds, one struct for each table, with the names of the
//! columns. No row names its file: all rows of a file are stored together.
//!
//! A column that only linking can fill isn't here, for example
//! `imports.resolved_path`. It is stored as NULL.
//!
//! `kind` and its relatives are texts, because the schema checks them.
#![expect(
    clippy::struct_excessive_bools,
    clippy::struct_field_names,
    reason = "the names and types are those of the columns"
)]

/// The row in `files`. `is_barrel` comes from linking.
#[derive(Clone, Debug)]
pub struct FileRow {
    /// Below the root of the project, with `/` on every platform.
    pub path: String,
    pub content_hash: String,
    pub size: i64,
    pub line_count: u32,
    pub language: &'static str,
    /// Milliseconds since 1970, as all times in the index.
    pub last_modified: i64,
    pub indexed_at: i64,
    pub has_side_effects: bool,
}

#[derive(Clone, Debug)]
pub struct ParseError {
    pub line: u32,
    pub column: u32,
    pub message: String,
}

/// What a TypeScript or JavaScript file holds, or the script of a Vue, Svelte
/// or Astro file. The order in each list is the order of the ids.
#[derive(Clone, Debug, Default)]
pub struct ScriptRows {
    pub symbols: Vec<Symbol>,
    pub imports: Vec<Import>,
    pub import_specifiers: Vec<ImportSpecifier>,
    pub scopes: Vec<Scope>,
    pub references: Vec<Reference>,
    pub metrics: Option<FileMetrics>,
    pub function_params: Vec<FunctionParam>,
    pub runtime_markers: Vec<RuntimeMarker>,
    pub test_suites: Vec<TestSuite>,
    pub exports: Vec<Export>,
    pub components: Vec<Component>,
    pub type_members: Vec<TypeMember>,
    pub type_heritage: Vec<TypeHeritage>,
    pub calls: Vec<Call>,
    pub dynamic_imports: Vec<DynamicImport>,
    pub jsx_elements: Vec<JsxElement>,
    pub jsx_attributes: Vec<JsxAttribute>,
    pub async_calls: Vec<AsyncCall>,
    pub try_catch: Vec<TryCatch>,
    pub decorators: Vec<Decorator>,
}

#[derive(Clone, Debug)]
pub struct Symbol {
    pub name: String,
    pub kind: &'static str,
    pub line_start: u32,
    pub line_end: u32,
    pub signature: String,
    pub is_exported: bool,
    pub is_default_export: bool,
    pub members: Option<String>,
    pub doc_comment: Option<String>,
    pub value: Option<String>,
    pub parent_name: Option<String>,
    pub visibility: Option<String>,
    pub complexity: Option<u32>,
    pub cognitive_complexity: Option<u32>,
    pub name_line: u32,
    pub name_column_start: u32,
    pub name_column_end: u32,
    pub scope_local_id: u32,
    pub body_line_count: Option<u32>,
    pub param_count: Option<u32>,
    pub nesting_depth: Option<u32>,
    pub return_type: Option<String>,
    pub is_async: bool,
    pub is_generator: bool,
    pub body_hash: Option<String>,
    pub class_scope_id: Option<u32>,
    /// JSON
    pub value_type: Option<String>,
    pub object_path: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Import {
    pub source: String,
    /// `import` or `require`
    pub kind: &'static str,
    /// JSON
    pub specifiers: String,
    pub is_type_only: bool,
    pub line_number: u32,
    pub line_end: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct ImportSpecifier {
    /// The index in [`ScriptRows::imports`].
    pub import: usize,
    pub source: String,
    pub line: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub imported_name: String,
    pub imported_line: Option<u32>,
    pub imported_column: Option<u32>,
    pub local_name: String,
    pub kind: &'static str,
    pub is_type_only: bool,
    pub specifier_column_start: Option<u32>,
    pub specifier_column_end: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct Scope {
    pub local_id: u32,
    pub kind: &'static str,
    pub parent_local_id: Option<u32>,
    pub line_start: u32,
    pub line_end: u32,
    pub owner_symbol_name: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Reference {
    pub name: String,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub kind: &'static str,
    pub scope_local_id: u32,
    pub is_write: bool,
    pub is_optional_member: bool,
    pub is_shorthand: bool,
    pub unindexed_scope_local_id: Option<u32>,
    pub is_qualifier: bool,
    pub taken_members: Option<String>,
}

#[derive(Clone, Debug)]
pub struct FileMetrics {
    pub total_lines: u32,
    pub code_lines: u32,
    pub blank_lines: u32,
    pub comment_lines: u32,
    pub let_count: u32,
    pub const_count: u32,
    pub var_count: u32,
    pub function_count: u32,
    pub arrow_count: u32,
    pub class_count: u32,
    pub interface_count: u32,
    pub export_count: u32,
}

#[derive(Clone, Debug)]
pub struct FunctionParam {
    pub owner_name: String,
    pub owner_kind: &'static str,
    pub position: u32,
    pub name: String,
    pub type_text: Option<String>,
    pub default_text: Option<String>,
    pub is_rest: bool,
    pub is_optional: bool,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
}

#[derive(Clone, Debug)]
pub struct RuntimeMarker {
    pub kind: &'static str,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub detail: Option<String>,
    pub scope_local_id: u32,
}

#[derive(Clone, Debug)]
pub struct TestSuite {
    pub name: String,
    pub kind: &'static str,
    pub line_start: u32,
    pub line_end: u32,
    /// The index in [`ScriptRows::test_suites`].
    pub parent: Option<usize>,
    pub is_skipped: bool,
    pub is_only: bool,
    pub is_todo: bool,
    pub is_conditional: bool,
    pub framework: &'static str,
}

#[derive(Clone, Debug)]
pub struct Export {
    pub name: String,
    pub kind: &'static str,
    pub is_default: bool,
    pub re_export_source: Option<String>,
    pub re_export_imported_name: Option<String>,
    pub line_start: u32,
    pub line_end: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub local_line: Option<u32>,
    pub local_column: Option<u32>,
    pub is_re_export: bool,
    pub statement_line_start: Option<u32>,
    pub is_type_only: bool,
}

#[derive(Clone, Debug)]
pub struct Component {
    pub name: String,
    pub props_type: Option<String>,
    /// JSON
    pub hooks_used: String,
    pub is_default_export: bool,
}

#[derive(Clone, Debug)]
pub struct TypeMember {
    pub symbol_name: String,
    pub name: String,
    pub r#type: Option<String>,
    pub is_optional: bool,
    pub is_readonly: bool,
    pub doc_comment: Option<String>,
    pub line_start: u32,
}

/// The base is resolved by linking. Until then it is `unresolved`.
#[derive(Clone, Debug)]
pub struct TypeHeritage {
    pub child_name: String,
    pub child_kind: &'static str,
    pub child_line_start: u32,
    pub child_scope_local_id: u32,
    pub child_class_scope_id: u32,
    pub relation: &'static str,
    pub base_simple_name: String,
    pub base_qualified_name: Option<String>,
    pub resolution_kind: &'static str,
    /// JSON
    pub type_args: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Call {
    pub caller_name: String,
    pub caller_scope: String,
    pub callee_name: String,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub args_count: Option<u32>,
    pub is_method_call: bool,
    pub is_constructor_call: bool,
    pub is_optional_chain: bool,
    pub is_optional_member: bool,
    pub provenance: Option<&'static str>,
    pub this_class: Option<ThisClass>,
    pub scope_local_id: Option<u32>,
    /// JSON
    pub receiver_type: Option<String>,
    /// The index in [`ScriptRows::symbols`].
    pub caller: Option<usize>,
}

#[derive(Clone, Copy, Debug)]
pub struct ThisClass {
    pub scope_id: u32,
    pub is_static: bool,
}

#[derive(Clone, Debug)]
pub struct DynamicImport {
    pub line_start: u32,
    pub column_start: u32,
    pub source_kind: &'static str,
    pub source_text: Option<String>,
    pub in_async_fn: bool,
    pub scope_local_id: u32,
    pub returned_to: Option<String>,
    pub type_taken: Option<String>,
}

#[derive(Clone, Debug)]
pub struct JsxElement {
    pub component_name: String,
    pub line_start: u32,
    pub line_end: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub is_self_closing: bool,
    pub is_fragment: bool,
    pub namespace_prefix: Option<String>,
    /// The index in [`ScriptRows::jsx_elements`].
    pub parent: Option<usize>,
    pub children_count: u32,
    pub is_lowercase: bool,
}

#[derive(Clone, Debug)]
pub struct JsxAttribute {
    /// The index in [`ScriptRows::jsx_elements`].
    pub element: usize,
    pub name: String,
    pub line: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub value_kind: &'static str,
    pub value_text: Option<String>,
}

#[derive(Clone, Debug)]
pub struct AsyncCall {
    pub caller_scope: String,
    pub awaited_expression: String,
    pub awaited_callee_name: Option<String>,
    pub line_start: u32,
    pub column_start: u32,
    pub in_loop: bool,
    pub in_try: bool,
    pub scope_local_id: u32,
}

#[derive(Clone, Debug)]
pub struct TryCatch {
    pub containing_scope_local_id: u32,
    pub try_line_start: u32,
    pub try_line_end: u32,
    pub has_catch: bool,
    pub catch_param: Option<String>,
    pub catch_rethrows: bool,
    pub catch_logs_only: bool,
    pub catch_is_empty: bool,
    pub has_finally: bool,
}

#[derive(Clone, Debug)]
pub struct Decorator {
    pub target: DecoratorTarget,
    /// `class`, `method`, `property`, `parameter` or `accessor`
    pub target_kind: &'static str,
    pub name: String,
    pub line: u32,
    pub column_start: u32,
    pub args_text: Option<String>,
}

/// Which symbol of the file a decorator belongs to.
#[derive(Clone, Debug)]
pub enum DecoratorTarget {
    /// The first symbol of a fitting kind that starts on this line.
    OnLine(u32),
    Named {
        line: u32,
        name: String,
    },
    /// Something without a symbol, for example a destructured parameter.
    NotASymbol,
}
