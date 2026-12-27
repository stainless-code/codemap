---
"@stainless-code/codemap": patch
---

**An index run respects the run of another user.** When two users of one machine share a project folder, codemap took the lock of the other one's running process for abandoned. Now `codemap` stops and names the process, and a question on the command line waits for it, up to 30 seconds.
