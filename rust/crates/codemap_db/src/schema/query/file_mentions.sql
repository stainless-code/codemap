CREATE TEMP TABLE file_mentions (
  -- Only in a query that reads it: the texts that name a file of unlinked_files. Never stored.
  path TEXT NOT NULL, -- the file of unlinked_files
  named_in TEXT NOT NULL, -- the file with the text, of any kind
  line_start INTEGER NOT NULL,
  is_note INTEGER NOT NULL, -- 1 in documentation or a comment, which loads nothing
  is_string INTEGER NOT NULL -- 1 where code only has the path in a string, so nobody knows what it does with it
) STRICT