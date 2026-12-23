---
"@stainless-code/codemap": patch
---

Copied code is no longer hidden. The index now stores every clone group, not only the 500 longest. `clones`, `clone-hotspots` and `duplicates` leave out test files unless you pass `include_tests=true`. When groups are cut, a message says how many there are. `duplicates` starts with the most repeated lines, shows 20 groups of at most 10 places (`group_limit` shows more groups, `duplicate_count` has the real number of places), and leaves out functions under 6 lines (`min_body_lines=2` brings the small ones back).
