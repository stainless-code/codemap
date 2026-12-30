use codemap_text::js;
use rusqlite::types::ValueRef;

/// The key in `object[key]()`, for a row `c` of `calls`: a text, a constant or
/// a member of an enum. The same as `KNOWN_KEY_SQL` in
/// `src/application/calls-through-keys.ts`, where questions use it too.
pub(super) const KNOWN_KEY: &str = r#"
    CASE WHEN substr(c.callee_name, instr(c.callee_name, '[') + 1, length(c.callee_name) - instr(c.callee_name, '[') - 1) GLOB '"*'
    THEN json_extract(substr(c.callee_name, instr(c.callee_name, '[') + 1, length(c.callee_name) - instr(c.callee_name, '[') - 1), '$')
    ELSE (
      SELECT CASE
        WHEN named.kind = 'const' AND r.name = substr(c.callee_name, instr(c.callee_name, '[') + 1, length(c.callee_name) - instr(c.callee_name, '[') - 1)
          AND NOT EXISTS (
            SELECT 1 FROM symbols other
            WHERE other.name = named.name AND other.file_path = named.file_path
              AND other.scope_local_id = named.scope_local_id
              AND other.kind IN ('const', 'let', 'var', 'param')
              AND (other.kind != 'const' OR other.value IS NOT named.value))
          THEN named.value
        WHEN named.kind = 'enum' THEN (
          SELECT member.value ->> 'value' FROM json_each(named.members) member
          WHERE r.name || '.' || (member.value ->> 'name') = substr(c.callee_name, instr(c.callee_name, '[') + 1, length(c.callee_name) - instr(c.callee_name, '[') - 1))
        END
      FROM "references" r
      CROSS JOIN bindings b ON b.reference_id = r.id
      CROSS JOIN symbols named ON named.id = b.resolved_symbol_id
      WHERE r.file_path = c.file_path AND r.line_start = c.line_start
        AND r.column_start = c.column_start AND r.kind = 'value') END"#;

/// JavaScript turns a number into a text of its own.
#[expect(clippy::cast_precision_loss, reason = "JavaScript has no other numbers")]
pub(super) fn text_of(key: ValueRef) -> Option<String> {
    match key {
        ValueRef::Null | ValueRef::Blob(_) => None,
        ValueRef::Integer(key) => Some(js::number(key as f64)),
        ValueRef::Real(key) => Some(js::number(key)),
        ValueRef::Text(key) => Some(String::from_utf8_lossy(key).into_owned()),
    }
}
