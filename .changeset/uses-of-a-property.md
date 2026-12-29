---
"@stainless-code/codemap": minor
---

**`codemap impact Class.property` lists the lines that use a property.** Before, it said that the property has "no direct caller". Now the first line says that it is a property, a getter or a setter, and how many lines use the name. Then come the lines with their code: first those where codemap knows that the object is of this class or interface, then those where only the name fits. Lines that use the name for another class or interface are left out and counted. codemap doesn't list the lines that build an object with `scope: …`, and the answer names the search that finds them.

In JSON, `target.property_kind` says what it is, `summary.uses` counts the lines, and `summary.uses_by_name` those where only the name fits.
