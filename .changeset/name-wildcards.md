---
"@stainless-code/codemap": patch
---

`%` in `name:` is now a wildcard in `show` and `snippet`: `name:%Scene%`, `name:Scene%` and `name:%Scene` find names, where before they found nothing. `_` is an ordinary character, so a lone `name:my_scene` is now an exact lookup like any other name, not a search for names that contain it.
