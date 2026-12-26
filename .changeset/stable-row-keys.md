---
"@stainless-code/codemap": minor
---

**An `introduced` gate no longer reports code that a change didn't touch**, because the key that says which finding a row is no longer depends on other code. On 60 merged changes of excalidraw, nest and cal.com, `find-await-in-loop` reported 56 new rows, of which 33 were old code. Now it reports the other 23.

- **Unnamed functions**: a function added at the top of a file shifted the numbers in `caller_scope`, such as `run.$anon_4`, so every `await` or call below it in an unnamed function counted as gone and new. Keys now leave the number out: `run.$anon`. This goes for `find-await-in-loop`, `find-call-sites`, and your own recipes and SQL with such a column. The rows still show the number.
- **`duplicates`**: a function that stops being a copy of one thing and becomes a copy of another is a new finding. When you change old copies in the same way, they count as introduced again.
- **`duplicates` in a gate counts all places of a group**, not only the first 10. **Counts can go up**, so run `codemap gate` once and raise `max` where the new count needs it. `codemap query --recipe duplicates` still shows 10 places per group, and all of them with `group_limit=-1`.
- **`visibility-tags`**: a changed signature no longer makes the tag of a function a new finding.

**Some `signal_id` values change once**: all of `duplicates` and `visibility-tags`, and those of rows with `$anon_` or `$member_` in a key column, such as `caller_scope`. Make a saved decision surface with such rows again before you compare it with new ids.
