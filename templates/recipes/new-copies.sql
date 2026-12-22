WITH params(min_tokens) AS (
  SELECT ?
),
streams AS (
  SELECT
    f.path AS file_path,
    jt.value AS tok,
    jl.value AS line,
    CAST(jt.key AS INTEGER) AS pos
  FROM clone_token_streams s
  JOIN files f ON f.content_hash = s.content_hash
  JOIN json_each(s.tokens) jt
  JOIN json_each(s.lines) jl ON jl.key = jt.key
  WHERE s.mode = 'strict'
    AND jt.value NOT IN ('/', 'hole')
    AND jt.value NOT GLOB 'f:*'
),
ranked AS (
  SELECT
    file_path,
    tok,
    line,
    ROW_NUMBER() OVER (PARTITION BY file_path ORDER BY pos) AS rnk
  FROM streams
),
windows AS (
  SELECT
    w.file_path,
    w.rnk AS start_rnk,
    w.line AS line_start,
    group_concat(x.tok, char(31) ORDER BY x.rnk) AS fp
  FROM ranked w
  JOIN ranked x
    ON x.file_path = w.file_path
    AND x.rnk BETWEEN w.rnk AND w.rnk + (SELECT min_tokens - 1 FROM params)
  GROUP BY w.file_path, w.rnk, w.line
  HAVING COUNT(*) = (SELECT min_tokens FROM params)
),
counted AS (
  SELECT *, COUNT(*) OVER (PARTITION BY fp) AS occ
  FROM windows
  WHERE fp IS NOT NULL
),
with_lines AS (
  SELECT
    c.file_path,
    c.line_start,
    (
      SELECT x.line FROM ranked x
      WHERE x.file_path = c.file_path
        AND x.rnk = c.start_rnk + (SELECT min_tokens - 1 FROM params)
    ) AS line_end,
    c.fp,
    c.start_rnk
  FROM counted c
  WHERE c.occ >= 2
)
SELECT DISTINCT
  w.file_path,
  w.line_start,
  w.line_end,
  COALESCE(
    (
      SELECT a.file_path FROM with_lines a
      WHERE a.fp = w.fp AND a.file_path <> w.file_path
      ORDER BY a.file_path, a.start_rnk
      LIMIT 1
    ),
    (
      SELECT a.file_path FROM with_lines a
      WHERE a.fp = w.fp AND a.start_rnk <> w.start_rnk
      ORDER BY a.start_rnk
      LIMIT 1
    )
  ) AS another_file_path,
  COALESCE(
    (
      SELECT a.line_start FROM with_lines a
      WHERE a.fp = w.fp AND a.file_path <> w.file_path
      ORDER BY a.file_path, a.start_rnk
      LIMIT 1
    ),
    (
      SELECT a.line_start FROM with_lines a
      WHERE a.fp = w.fp AND a.start_rnk <> w.start_rnk
      ORDER BY a.start_rnk
      LIMIT 1
    )
  ) AS another_line_start
FROM with_lines w
ORDER BY w.file_path, w.line_start, w.line_end, another_file_path, another_line_start
LIMIT 500;
