---
"@stainless-code/codemap": patch
---

Five new recipes. `public-api` lists what a file or a package of the project exports, through every re-export. `package-usage` lists the libraries you use, or the names you take from one. `importers-of-file` lists who imports a file. `copies-of-file` lists where else its code is (needs copied-code detection). `unused-files` lists code files that nothing imports; check them before deleting, and read the message when the list is unsafe.
