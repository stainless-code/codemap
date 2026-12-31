-- Back again, so that both indexes have the same tables.
UPDATE plain_calls SET (callee_symbol_id, callee_resolution_kind, receiver_symbol_id) = (
  SELECT callee_symbol_id, callee_resolution_kind, receiver_symbol_id
  FROM main.calls WHERE id = plain_calls.id);
DROP VIEW temp.calls;
DROP VIEW temp."references";
DROP TRIGGER number_file;
DROP TABLE calls;
DROP TABLE "references";
DROP TABLE file_numbers;
ALTER TABLE plain_calls RENAME TO calls;
ALTER TABLE plain_references RENAME TO "references";
