---
"@stainless-code/codemap": patch
---

A file that cannot be read (for example `chmod 000`) no longer disappears silently: it lands in `parse_errors` with the reason (such as permission denied), the run summary names it, and it indexes normally on a later run once it can be read again. A file that vanished during the run is not an error.
