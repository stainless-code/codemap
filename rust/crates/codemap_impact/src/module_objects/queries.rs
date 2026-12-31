use std::sync::LazyLock;

use crate::sql::{ENTRY_NAME, NAMESPACES, NOT_CLOSING_TAG, NOT_IMPORT_OR_EXPORT, OFFERS};

/// How many names a path like `api.users.save` may have.
const LONGEST_PATH: u32 = 3;

/// `const api = …`, not a name taken out of something.
const IS_PLAIN: &str = "(t.signature GLOB t.kind || ' *')";

const IS_NAMESPACE_CHAIN: &str = "r.to_name = '*' AND r.from_name != '*'";

/// `save` in `const { save: go, open = … } = await import("./x")`. Its value says
/// where it comes from, whatever stands between it and the load.
const IS_PART_OF_LOAD: &str = r#"(NOT (t.signature GLOB t.kind || ' *') AND CASE
    WHEN l.source IS NULL THEN t.value_type GLOB '[[]"require",[[]*'
    ELSE json_extract(t.value_type, '$[0].import') IS l.source END)"#;

/// Something may replace the value: `{ save = noop }`.
const IS_UNCLEAR: &str = r#"'*,"or"[],]*'"#;

const EXPORTS_OF_SPECIFIER: &str = "CROSS JOIN exports e ON e.file_path = s.file_path
    AND e.is_re_export = 0 AND COALESCE(e.re_export_imported_name, e.name) = s.local_name";

/// The names of `TEST_OBJECTS` and `TEST_LOADERS` in `codemap_js`.
const TEST_LOAD_NAMES: &str =
    "'vi', 'vitest', 'jest', 'importActual', 'importMock', 'requireActual', 'requireMock'";

/// `vi.mock(import("./x"))` takes only the path.
/// <https://vitest.dev/api/vi.html#vi-mock>
const IS_MOCK: &str = "EXISTS (
    SELECT 1 FROM calls c
    WHERE c.file_path = d.file_path AND c.callee_name IN ('vi.mock', 'vi.doMock')
      AND c.line_start = d.line_start
      AND c.column_end + length('(import(') = d.column_start
  )";

/// `lazy(() => import("./page"))` shows what the file exports as default.
const LOADS_DEFAULT: &str = "EXISTS (
    SELECT 1 FROM import_specifiers p
    WHERE p.file_path = l.file_path AND l.returned_to = p.local_name
        || IIF(p.source = 'react' AND p.imported_name IS NOT 'lazy', '.lazy', '')
      AND p.source IN ('react', 'next/dynamic', '@loadable/component')
      AND (p.source = 'react' OR p.imported_name = 'default')
  )";

/// What the step after a load takes: `save` for `.save`, `*` if none follows.
fn taken_by_step(step: u32) -> String {
    format!(
        "CASE WHEN json_type(t.value_type, '$[{step}]') IS NULL THEN '*'
                WHEN json_extract(t.value_type, '$[{step}]') GLOB '.*'
                THEN substr(json_extract(t.value_type, '$[{step}]'), 2) END"
    )
}

/// A line and a column in one number. A load without a column comes first in its line.
fn place(row: &str, column: &str) -> String {
    format!("(({row}.line_start << 32) + COALESCE({row}.{column}, 0))")
}

/// Under which paths the wanted symbols can be reached, from which modules.
pub(super) static PATHS: LazyLock<String> = LazyLock::new(|| {
    let exported_as_namespace = format!(
        "CROSS JOIN imports i ON i.resolved_path = n.file_path
  CROSS JOIN import_specifiers s ON s.import_id = i.id AND s.kind = 'namespace'
  {EXPORTS_OF_SPECIFIER}"
    );
    format!(
        include_str!("paths.sql"),
        offers = OFFERS,
        is_namespace_chain = IS_NAMESPACE_CHAIN,
        exported_as_namespace = exported_as_namespace,
        longest_path = LONGEST_PATH,
    )
});

/// Where the modules of a JSON array are imported or loaded as a whole.
pub(super) static LOCALS: LazyLock<String> = LazyLock::new(|| locals("1"));

/// Without the originals that a mock takes: `vi.mock("./api", async () => ({
/// ...(await vi.importActual("./api")) }))` uses nothing by itself.
pub(super) static LOCALS_OUTSIDE_MOCKS: LazyLock<String> =
    LazyLock::new(|| locals("d.returned_to IS NOT 'vi.mock'"));

/// `loads_read` picks the rows `d` of `dynamic_imports` that count.
fn locals(loads_read: &str) -> String {
    let (first, second) = (taken_by_step(1), taken_by_step(2));
    let taken_by_load = format!(
        r"CASE
           WHEN json_extract(t.value_type, '$[0].import') = l.source THEN {first}
           WHEN l.source IS NULL AND json_extract(t.value_type, '$[0]') = 'require'
             AND t.value_type NOT GLOB {IS_UNCLEAR}
           THEN {second}
         END"
    );
    format!(
        include_str!("locals.sql"),
        exports_of_specifier = EXPORTS_OF_SPECIFIER,
        is_namespace_chain = IS_NAMESPACE_CHAIN,
        entry_name = ENTRY_NAME,
        is_mock = IS_MOCK,
        loads_read = loads_read,
        taken_by_load = taken_by_load,
        is_plain = IS_PLAIN,
        is_part_of_load = IS_PART_OF_LOAD,
        is_unclear = IS_UNCLEAR,
        test_load_names = TEST_LOAD_NAMES,
        loads_default = LOADS_DEFAULT,
        place_of_import = place("d", "column_start"),
        place_of_load = place("l", "column_start"),
        place_of_param = place("p", "name_column_start"),
        place_of_write = place("w", "column_start"),
    )
}

/// All files that something gets as an object, and under which names other files
/// export them.
pub(super) static MODULES: LazyLock<String> =
    LazyLock::new(|| format!(include_str!("modules.sql"), namespaces = NAMESPACES));

pub(super) static LOCAL_REFERENCES: LazyLock<String> = LazyLock::new(|| {
    format!(
        include_str!("local_references.sql"),
        not_closing_tag = NOT_CLOSING_TAG,
        not_import_or_export = NOT_IMPORT_OR_EXPORT,
    )
});

pub(super) const MEMBERS: &str = include_str!("members.sql");
