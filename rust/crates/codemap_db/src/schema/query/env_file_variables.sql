CREATE TEMP TABLE env_file_variables (
  -- Only in a query that reads it: the names in files such as .env.example, without the values. Never stored.
  name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  line_start INTEGER NOT NULL
) STRICT