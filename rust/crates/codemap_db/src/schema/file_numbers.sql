-- A path is long, and an index names it a million times. So `calls` and
-- "references" have the number of the file instead.
CREATE TABLE IF NOT EXISTS file_numbers (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE REFERENCES files(path) ON DELETE CASCADE
) STRICT;
-- A file keeps its number until it is deleted.
CREATE TRIGGER IF NOT EXISTS number_file AFTER INSERT ON files
BEGIN
  INSERT INTO file_numbers (path) VALUES (new.path);
END;
