---
"@stainless-code/codemap": minor
---

Add two read-only MCP tools (also on `POST /tool/…`): `decision_surface` builds a decision surface inline — the same document `codemap query --surface` writes — from a recipe or ad-hoc SQL, with no file involved; `verify` checks citations against it and returns the same report `codemap verify --json` prints. Cite findings by `signal_id` and check them with `verify` before posting: `valid` means the row and its evidence are unchanged, `stale` means the cited code changed, and `unknown` means the id was invented or the row is gone. Bad input returns a clear client error (a malformed surface, `sql` with `params`, or no `cite`/`text`) rather than a server error; over HTTP, note the 1 MiB request-body cap — narrow with `params`, or use `codemap verify` against a file, for large surfaces.
