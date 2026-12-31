-- Back again, so that both indexes have the same tables.
UPDATE plain_calls SET (callee_symbol_id, callee_resolution_kind, receiver_symbol_id) = (
  SELECT callee_symbol_id, callee_resolution_kind, receiver_symbol_id
  FROM call_rows WHERE id = plain_calls.id);
DROP VIEW calls;
DROP VIEW "references";
DROP TRIGGER number_file;
DROP TABLE call_rows;
DROP TABLE reference_rows;
DROP TABLE file_numbers;
ALTER TABLE plain_calls RENAME TO calls;
ALTER TABLE plain_references RENAME TO "references";
