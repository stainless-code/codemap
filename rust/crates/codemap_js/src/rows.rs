//! What one file holds: the rows of the TypeScript version, in the same order.
//! They borrow their text from the source and the arena. References between
//! rows are indexes, because ids are only known when the rows are stored.

use serde::{Serialize, Serializer};

use crate::value_type::ValueType;

/// The index has it as text.
#[expect(clippy::ref_option, reason = "serde wants a reference to the field")]
fn as_json<S: Serializer>(value: &Option<ValueType<'_>>, serializer: S) -> Result<S::Ok, S::Error> {
    value.map(ValueType::to_json).serialize(serializer)
}

/// An enum whose variants have a fixed text in the index.
macro_rules! texts {
    ($(#[$meta:meta])* $name:ident { $($(#[$note:meta])* $variant:ident = $text:literal,)+ }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum $name { $($(#[$note])* $variant,)+ }

        impl $name {
            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text,)+ }
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(self.as_str())
            }
        }
    };
}

texts!(SymbolKind {
    AwaitUsing = "await using",
    Class = "class",
    /// A Vue file.
    Component = "component",
    Const = "const",
    Enum = "enum",
    Function = "function",
    Getter = "getter",
    Interface = "interface",
    Let = "let",
    Method = "method",
    Namespace = "namespace",
    Param = "param",
    Property = "property",
    Setter = "setter",
    Type = "type",
    TypeParam = "type-param",
    Using = "using",
    Var = "var",
});

texts!(ImportKind { Import = "import", Require = "require", });

texts!(SpecifierKind {
    Default = "default",
    Named = "named",
    Namespace = "namespace",
    SideEffect = "side-effect",
});

texts!(ExportKind { ReExport = "re-export", Type = "type", Value = "value", });

texts!(ScopeKind {
    Arrow = "arrow",
    Block = "block",
    Catch = "catch",
    Class = "class",
    For = "for",
    Function = "function",
    Interface = "interface",
    Method = "method",
    Module = "module",
    Namespace = "namespace",
    TypeAlias = "type-alias",
});

texts!(ReferenceKind { Jsx = "jsx", Member = "member", Type = "type", Value = "value", });

texts!(Relation { Extends = "extends", Implements = "implements", });

texts!(HeritageResolution {
    QualifiedUnresolved = "qualified-unresolved",
    Unresolved = "unresolved",
});

texts!(Provenance { Ast = "ast", Creates = "creates", });

texts!(OwnerKind {
    Arrow = "arrow",
    Constructor = "constructor",
    Function = "function",
    Getter = "getter",
    Method = "method",
    Setter = "setter",
});

texts!(RuntimeMarkerKind {
    Console = "console",
    Debugger = "debugger",
    ImportMetaEnv = "import-meta-env",
    ProcessEnv = "process-env",
    Throw = "throw",
});

texts!(TestKind {
    Context = "context",
    Describe = "describe",
    It = "it",
    Suite = "suite",
    Test = "test",
});

texts!(Framework {
    BunTest = "bun-test",
    Deno = "deno",
    Jest = "jest",
    Mocha = "mocha",
    NodeTest = "node-test",
    Unknown = "unknown",
    Vitest = "vitest",
});

texts!(SourceKind {
    Expression = "expression",
    Literal = "literal",
    /// `import.meta.glob`, with a [`codemap_text::LoadPattern`] as JSON.
    Pattern = "pattern",
    Template = "template",
    Type = "type",
});

texts!(JsxValueKind {
    Boolean = "boolean",
    Element = "element",
    Expression = "expression",
    Spread = "spread",
    String = "string",
});

texts!(DecoratorTarget {
    Accessor = "accessor",
    Class = "class",
    Method = "method",
    Parameter = "parameter",
    Property = "property",
});

#[derive(Debug, Clone, Serialize)]
#[expect(clippy::struct_excessive_bools, reason = "each one is a column")]
pub struct SymbolRow<'a> {
    pub name: &'a str,
    pub kind: SymbolKind,
    pub line_start: u32,
    pub line_end: u32,
    pub signature: &'a str,
    pub is_exported: bool,
    pub is_default_export: bool,
    /// JSON
    pub members: Option<&'a str>,
    pub doc_comment: Option<&'a str>,
    pub value: Option<&'a str>,
    pub parent_name: Option<&'a str>,
    pub visibility: Option<&'static str>,
    pub complexity: Option<u32>,
    pub cognitive_complexity: Option<u32>,
    /// Only if the name isn't on the first line.
    pub name_line: Option<u32>,
    pub name_column_start: u32,
    pub name_column_end: u32,
    pub scope_local_id: Option<u32>,
    pub class_scope_id: Option<u32>,
    #[serde(serialize_with = "as_json")]
    pub value_type: Option<ValueType<'a>>,
    pub object_path: Option<&'a str>,
    pub body_line_count: Option<u32>,
    pub param_count: Option<u32>,
    pub nesting_depth: Option<u32>,
    pub return_type: Option<&'a str>,
    pub is_async: bool,
    pub is_generator: bool,
    pub body_hash: Option<&'a str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportRow<'a> {
    pub source: &'a str,
    pub kind: ImportKind,
    /// JSON
    pub specifiers: &'a str,
    pub is_type_only: bool,
    pub line_number: u32,
    pub line_end: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportSpecifierRow<'a> {
    pub source: &'a str,
    pub line: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub imported_name: &'a str,
    pub imported_line: Option<u32>,
    pub imported_column: Option<u32>,
    pub local_name: &'a str,
    pub kind: SpecifierKind,
    pub is_type_only: bool,
    pub import_index: u32,
    pub specifier_column_start: Option<u32>,
    pub specifier_column_end: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExportRow<'a> {
    pub name: &'a str,
    pub kind: ExportKind,
    pub is_default: bool,
    pub re_export_source: Option<&'a str>,
    pub re_export_imported_name: Option<&'a str>,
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

#[derive(Debug, Clone, Serialize)]
pub struct ComponentRow<'a> {
    pub name: &'a str,
    pub props_type: Option<&'a str>,
    /// JSON
    pub hooks_used: &'a str,
    pub is_default_export: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TypeMemberRow<'a> {
    pub symbol_name: &'a str,
    pub name: &'a str,
    #[serde(rename = "type")]
    pub type_text: Option<&'a str>,
    pub is_optional: bool,
    pub is_readonly: bool,
    pub doc_comment: Option<&'a str>,
    pub line_start: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct TypeHeritageRow<'a> {
    pub child_name: &'a str,
    pub child_kind: SymbolKind,
    pub child_line_start: u32,
    pub child_scope_local_id: u32,
    pub child_class_scope_id: u32,
    pub relation: Relation,
    pub base_simple_name: &'a str,
    pub base_qualified_name: Option<&'a str>,
    pub resolution_kind: HeritageResolution,
    pub type_args: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ThisClass {
    #[serde(rename = "scopeId")]
    pub scope_id: u32,
    #[serde(rename = "isStatic")]
    pub is_static: bool,
}

#[derive(Debug, Clone, Serialize)]
#[expect(clippy::struct_excessive_bools, reason = "each one is a column")]
pub struct CallRow<'a> {
    pub caller_name: &'a str,
    pub caller_scope: &'a str,
    pub callee_name: &'a str,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
    /// Unknown if an argument is spread.
    pub args_count: Option<u32>,
    pub is_method_call: bool,
    pub is_constructor_call: bool,
    pub is_optional_chain: bool,
    pub is_optional_member: bool,
    pub provenance: Provenance,
    pub caller_symbol_index: Option<u32>,
    pub this_class: Option<ThisClass>,
    pub scope_local_id: Option<u32>,
    #[serde(serialize_with = "as_json")]
    pub receiver_type: Option<ValueType<'a>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScopeRow<'a> {
    pub local_id: u32,
    pub kind: ScopeKind,
    pub parent_local_id: Option<u32>,
    pub line_start: u32,
    pub line_end: u32,
    pub owner_symbol_name: Option<&'a str>,
}

#[derive(Debug, Clone, Serialize)]
#[expect(clippy::struct_excessive_bools, reason = "each one is a column")]
pub struct ReferenceRow<'a> {
    pub name: &'a str,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub kind: ReferenceKind,
    pub scope_local_id: u32,
    pub is_write: bool,
    pub is_optional_member: bool,
    pub is_shorthand: bool,
    pub unindexed_scope_local_id: Option<u32>,
    pub is_qualifier: bool,
    /// JSON
    pub taken_members: Option<&'a str>,
}

#[derive(Debug, Clone, Default, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
pub struct FunctionParamRow<'a> {
    pub owner_name: &'a str,
    pub owner_kind: OwnerKind,
    pub position: u32,
    pub name: &'a str,
    pub type_text: Option<&'a str>,
    pub default_text: Option<&'a str>,
    pub is_rest: bool,
    pub is_optional: bool,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeMarkerRow<'a> {
    pub kind: RuntimeMarkerKind,
    pub line_start: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub detail: Option<&'a str>,
    pub scope_local_id: u32,
}

#[derive(Debug, Clone, Serialize)]
#[expect(clippy::struct_excessive_bools, reason = "each one is a column")]
pub struct TestSuiteRow<'a> {
    pub name: &'a str,
    pub kind: TestKind,
    pub line_start: u32,
    pub line_end: u32,
    pub parent_index: Option<u32>,
    pub is_skipped: bool,
    pub is_only: bool,
    pub is_todo: bool,
    pub is_conditional: bool,
    pub framework: Framework,
}

#[derive(Debug, Clone, Serialize)]
pub struct DynamicImportRow<'a> {
    pub line_start: u32,
    pub column_start: u32,
    pub source_kind: SourceKind,
    pub source_text: &'a str,
    pub in_async_fn: bool,
    pub scope_local_id: u32,
    pub returned_to: Option<&'a str>,
    pub type_taken: Option<&'a str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct JsxElementRow<'a> {
    pub component_name: &'a str,
    pub line_start: u32,
    pub line_end: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub is_self_closing: bool,
    pub is_fragment: bool,
    pub namespace_prefix: Option<&'a str>,
    pub children_count: u32,
    pub is_lowercase: bool,
    #[serde(rename = "_local_id")]
    pub local_id: u32,
    #[serde(rename = "_parent_local_id")]
    pub parent_local_id: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct JsxAttributeRow<'a> {
    pub element_local_id: u32,
    pub name: &'a str,
    pub line: u32,
    pub column_start: u32,
    pub column_end: u32,
    pub value_kind: JsxValueKind,
    pub value_text: Option<&'a str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AsyncCallRow<'a> {
    pub caller_scope: &'a str,
    pub awaited_expression: &'a str,
    pub awaited_callee_name: Option<&'a str>,
    pub line_start: u32,
    pub column_start: u32,
    pub in_loop: bool,
    pub in_try: bool,
    pub scope_local_id: u32,
}

#[derive(Debug, Clone, Serialize)]
#[expect(clippy::struct_excessive_bools, reason = "each one is a column")]
pub struct TryCatchRow<'a> {
    pub containing_scope_local_id: u32,
    pub try_line_start: u32,
    pub try_line_end: u32,
    pub has_catch: bool,
    pub catch_param: Option<&'a str>,
    pub catch_rethrows: bool,
    pub catch_logs_only: bool,
    pub catch_is_empty: bool,
    pub has_finally: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DecoratorRow<'a> {
    pub target_kind: DecoratorTarget,
    pub target_line_start: u32,
    pub target_name: Option<&'a str>,
    pub name: &'a str,
    pub line: u32,
    pub column_start: u32,
    pub args_text: Option<&'a str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ParseErrorRow {
    pub line: u32,
    pub column: u32,
    pub message: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRows<'a> {
    pub parse_errors: Vec<ParseErrorRow>,
    pub symbols: Vec<SymbolRow<'a>>,
    pub imports: Vec<ImportRow<'a>>,
    pub import_specifiers: Vec<ImportSpecifierRow<'a>>,
    pub exports: Vec<ExportRow<'a>>,
    pub components: Vec<ComponentRow<'a>>,
    pub type_members: Vec<TypeMemberRow<'a>>,
    pub type_heritage: Vec<TypeHeritageRow<'a>>,
    pub calls: Vec<CallRow<'a>>,
    pub scopes: Vec<ScopeRow<'a>>,
    pub references: Vec<ReferenceRow<'a>>,
    pub file_metrics: FileMetrics,
    pub function_params: Vec<FunctionParamRow<'a>>,
    pub runtime_markers: Vec<RuntimeMarkerRow<'a>>,
    pub test_suites: Vec<TestSuiteRow<'a>>,
    pub dynamic_imports: Vec<DynamicImportRow<'a>>,
    pub jsx_elements: Vec<JsxElementRow<'a>>,
    pub jsx_attributes: Vec<JsxAttributeRow<'a>>,
    pub async_calls: Vec<AsyncCallRow<'a>>,
    pub try_catch_rows: Vec<TryCatchRow<'a>>,
    pub decorators: Vec<DecoratorRow<'a>>,
    pub has_side_effects: bool,
}

/// What counts of the scripts in a Vue, Svelte, Astro or MDX file.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptRows<'a> {
    pub parse_errors: Vec<ParseErrorRow>,
    pub imports: Vec<ImportRow<'a>>,
    pub import_specifiers: Vec<ImportSpecifierRow<'a>>,
    /// Only those from other modules.
    pub exports: Vec<ExportRow<'a>>,
    /// Only those with a plain path.
    pub dynamic_imports: Vec<DynamicImportRow<'a>>,
    /// Only the environment variables.
    pub runtime_markers: Vec<RuntimeMarkerRow<'a>>,
}
