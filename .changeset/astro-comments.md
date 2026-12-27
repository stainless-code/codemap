---
"@stainless-code/codemap": patch
---

**An Astro file without frontmatter that starts with many HTML comments no longer hangs the index.** Every further comment nearly doubled the time, and 30 comments took about 40 seconds. Now it takes less than a millisecond, also with hundreds of comments.

Also, a `---` behind markup is no longer read as the start of the frontmatter when a comment stands before and after that markup.
