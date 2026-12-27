---
"@stainless-code/codemap": patch
---

**An index run waits for the run of another user.** When two users of one machine share a project folder, codemap took the lock of the other one's running process for abandoned.
