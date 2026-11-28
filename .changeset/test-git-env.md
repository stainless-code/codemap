---
---

Tests strip inherited repository-local `GIT_*` variables through a `bun test` preload, so fixture repos created inside a Git hook never write the caller's index (#361).
