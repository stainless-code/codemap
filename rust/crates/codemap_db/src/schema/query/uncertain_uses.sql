CREATE TEMP TABLE uncertain_uses (
  -- Only in a query that reads it: things that no code uses, but that something else may use. Never stored.
  file_path TEXT NOT NULL,
  name TEXT NOT NULL, -- * is the whole file, and 'export *' only a line such as export * from './a'
  used TEXT NOT NULL, -- possibly or unknown
  why TEXT NOT NULL, -- named_in_text, has_decorator and so on, see the recipe unimported-exports
  seen_at TEXT, -- the place that says so, as file:line
  PRIMARY KEY (file_path, name)
) STRICT