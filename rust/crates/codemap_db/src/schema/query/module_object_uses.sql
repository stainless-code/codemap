CREATE TEMP TABLE module_object_uses (
  -- Only in a query that reads it: what code takes from a module that it has as an object (import * as x, import(), require()). Never stored.
  module TEXT NOT NULL, -- the file that is imported
  name TEXT NOT NULL, -- the export that is taken, or '*' where the code hands on the whole object, so it can use any value in it
  file_path TEXT NOT NULL,
  line_start INTEGER NOT NULL -- of the first such place in the file
) STRICT