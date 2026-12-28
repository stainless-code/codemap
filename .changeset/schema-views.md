---
"@stainless-code/codemap": patch
---

**`codemap schema` lists the views of the index too, not only its tables.** So do `codemap skill schema` and `codemap://schema`. An agent that looks there now finds `framework_entry_files`, `import_only_files`, `import_only_uses`, `package_imports` and `test_files`, which its SQL could already read.
