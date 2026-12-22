---
"@stainless-code/codemap": patch
---

After a rename that only changes upper and lower case, on macOS and Windows, files no longer disappear from the index, show up twice, or keep their old name. File paths and import targets now always use the spelling on disk, also when an import is written in another case, and files with accents in their name are found however the disk stores them.
