CREATE TEMP TABLE hits (
  -- Only in a query with a text to search for: --text, or texts over MCP and HTTP. One row per line, never stored.
  file_path TEXT NOT NULL,
  line_start INTEGER NOT NULL,
  column_start INTEGER NOT NULL, -- of the first place in the line, from 0
  text TEXT NOT NULL, -- the whole line
  section TEXT NOT NULL, -- code, tests or other
  symbol_name TEXT, -- the innermost function, class or test around the line
  symbol_id INTEGER -- symbols.id, for a function without a row there the id of the one around it, or NULL for a test and in a file that isn't indexed
) STRICT