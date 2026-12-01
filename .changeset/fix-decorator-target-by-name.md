---
"@stainless-code/codemap": patch
---

Fix decorator target resolution when a decorated class or member shares its start line with another symbol, as in a one-line `namespace N { @dec export class C {} }`. The decorated target's name is now recorded at extraction, and `target_symbol_id` resolves by name and kind on that line. The decorator then targets the class instead of the namespace, including in a merged `namespace C { @dec class C {} }`.
