---
"@stainless-code/codemap": patch
---

Copied code is no longer hidden. The index now stores every clone group, not only the 500 longest. `clones`, `clone-hotspots` and `duplicates` leave out test files unless you pass `include_tests=true`. `clones` and `duplicates` say how many groups there are in `total_groups`. `duplicates` starts with the most repeated lines, limits by group instead of by row, and leaves out functions under 6 lines (`min_body_lines=2` brings the small ones back).
