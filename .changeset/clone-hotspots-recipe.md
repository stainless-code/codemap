---
"@stainless-code/codemap": patch
---

New `clone-hotspots` recipe ranks files by duplicated code tokens, so you can see where copied code is concentrated. Overlapping copies count once. It needs `clones.enabled` or `--with-clones`; without it the recipe returns no rows.
