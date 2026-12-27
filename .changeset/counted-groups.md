---
"@stainless-code/codemap": minor
---

**A gate counts one finding for one import cycle and one group of copies.** Before, a cycle of five files counted five times. The answer still lists every row:

```text
fail  Import cycles (error)  2 cycles, 7 rows, your limit is 1
```

- **Look at `max` in your gates** on `circular-imports`, `duplicates` and `clones`: it is now a number of cycles or groups. A limit made for rows is too high.
- **With `scope: "introduced"`**, a cycle or group counts once when it is new or got a new file or copy. It doesn't count when Git sees its files as renamed.
- **`--summary`, `--group-by` and `--format badge`** count the same way for these recipes. In the JSON of a gate, `count` is the number of cycles or groups, and the new `counted` says both numbers in words.
- **Your own recipes** can do this too, with a `group:` block that names the column and the noun:

  ```yaml
  group:
    column: cycle_id
    noun: cycle
  ```

- **`codemap changes`** no longer calls an old cycle new when only the kind of an import in it changed, such as from `import()` to a static import. Gates never did.
