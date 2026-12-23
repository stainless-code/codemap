---
"@stainless-code/codemap": patch
---

An update after an edit no longer costs more when many files import the edited one. codemap compares what other files can see of the file, that is its exports, classes and types, and resolves only the files that import a changed name. An edit inside a function leaves all others alone. In n8n, an update after editing a file with 959 importers takes 0.9 seconds (0.12.0: 1.7), and in cal.com one after any single file 0.3 seconds (0.12.0: 0.4).
