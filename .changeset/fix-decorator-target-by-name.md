---
"@stainless-code/codemap": patch
---

Fix decorator target resolution so every decorated class and member resolves `target_symbol_id` to its own symbol. Decorator `target_line_start` now uses the same `node.start` offset as the symbols extractor, so multi-line targets (`@dec` on its own line) share the target's `line_start` instead of missing it; `target_symbol_id` matches by name and kind on that line. The line-only fallback is now restricted to the target's kinds, so computed members (null name) and adapters that omit `target_name` (`undefined`, now optional) fall back to line plus kind and never bind an unrelated symbol such as a namespace or class. A decorated getter or setter on its own line resolves to that accessor (a getter and setter sharing one line still resolve to the first), and one-line cases like `namespace N { @dec export class C {} }` and merged `namespace C { @dec class C {} }` keep targeting the class.
