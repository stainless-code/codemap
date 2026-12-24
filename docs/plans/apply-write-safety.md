# Apply write-safety hardening — plan

> **Status:** open · **Priority:** P2
>
> **Motivator:** `codemap apply` checks every row against the file on disk, then writes. An edit that someone else saves between the check and the write is lost, and the new file is not flushed to disk before it replaces the old one.
>
> **Roadmap:** [§ Core substrate & platform](../roadmap.md#core-substrate--platform) · extends the shipped [apply engine](../architecture.md#apply--input-modes-transport-and-policy)

---

## What exists

In [`apply-engine.ts`](../../src/application/apply-engine.ts), used by every transport:

- Phase 1 reads each file once, keeps its text and SHA-256 in `sourceCache`, and compares the hash with `if_hash` or `files.content_hash`. A mismatch is `file content changed since rows were computed`.
- Files that are not valid UTF-8 are refused. A byte-order mark is kept.
- Phase 2 writes a temporary file next to the target, copies the file mode and renames it. The rename is atomic per file.

## What is open

| #   | Decision                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| W.1 | **Check again before the write.** Phase 2 reads the files again and compares their hash with the one in `sourceCache`. A mismatch is a conflict, and the whole run stops before the first write. |
| W.2 | **Flush before the rename.** Open, write, `fsync` and close the temporary file, then rename it.                                                                                                  |
| W.3 | **Mixed line endings.** Skip a file that has both `\r\n` and bare `\n`, with the conflict reason `mixed line endings`. See Q1.                                                                   |

Start with W.1. A rollback across files stays out of scope ([rejected alternatives](../architecture.md#apply--input-modes-transport-and-policy)), and so do lock files.

## Open questions

- **Q1 — Is W.3 still wanted?** The engine splits on `\n` only and joins with `\n`, so it already keeps mixed line endings as they are. The rule would refuse files that work today.

## Acceptance

- [ ] A file edited between phase 1 and phase 2 gives a conflict, and no file is changed
- [ ] The descriptions of the apply tools say that files are checked again
- [ ] [`architecture.md`](../architecture.md) § Apply wiring and the header of `apply-engine.ts` no longer describe the gap

Related: [#567](https://github.com/stainless-code/codemap/issues/567) has the temporary file that a killed run leaves behind.
