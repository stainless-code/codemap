WITH params(min_tokens) AS (
  SELECT ?
),
instances AS (
  SELECT
    g.id AS group_id,
    g.token_length,
    g.id AS gid,
    i.file_path,
    i.line_start,
    i.line_end,
    i.token_start
  FROM clone_groups g
  JOIN clone_instances i ON i.group_id = g.id
  WHERE g.token_length >= (SELECT min_tokens FROM params)
)
SELECT
  w.file_path,
  w.line_start,
  w.line_end,
  (
    SELECT a.file_path FROM instances a
    WHERE a.group_id = w.group_id
      AND NOT (a.file_path = w.file_path AND a.token_start = w.token_start)
    ORDER BY (a.file_path = w.file_path), a.file_path, a.token_start
    LIMIT 1
  ) AS another_file_path,
  (
    SELECT a.line_start FROM instances a
    WHERE a.group_id = w.group_id
      AND NOT (a.file_path = w.file_path AND a.token_start = w.token_start)
    ORDER BY (a.file_path = w.file_path), a.file_path, a.token_start
    LIMIT 1
  ) AS another_line_start,
  (
    SELECT a.line_end FROM instances a
    WHERE a.group_id = w.group_id
      AND NOT (a.file_path = w.file_path AND a.token_start = w.token_start)
    ORDER BY (a.file_path = w.file_path), a.file_path, a.token_start
    LIMIT 1
  ) AS another_line_end,
  w.token_length AS copied_tokens,
  CAST(w.gid AS TEXT) AS block_hash
FROM instances w
ORDER BY
  w.file_path, w.line_start, w.line_end,
  another_file_path, another_line_start, another_line_end
LIMIT 500;
