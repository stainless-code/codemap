# codemap_lockfiles

What another lock file installs: which packages that a `package.json` names are different now, by themselves or through one that they need. New in the Rust version (#839).

```rust
let before = read("pnpm-lock.yaml", &old_text, &manifests)?;
let now = read("pnpm-lock.yaml", &new_text, &manifests)?;
for update in updates(&before, &now) {
    // folder, name, before, after, through
}
let asking = now.needing("path-to-regexp"); // [("", "express")]
```

It only compares texts. It opens no files and asks no registry.

## Formats

| File                                       | Reads                                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `package-lock.json`, `npm-shrinkwrap.json` | npm 7 and later. An older one has no list of what the project asks for                        |
| `pnpm-lock.yaml`                           | `lockfileVersion` 5 to 9, and the JSON of 13                                                  |
| `yarn.lock`                                | Yarn 1 and Berry. The one of Yarn 1 doesn't say who asks for a package, so `manifests` has to |
| `bun.lock`                                 | All. `bun.lockb` can only be read by Bun                                                      |

The lock files of other languages, such as `uv.lock` or `Cargo.lock`, are known by their names, and nobody reads them yet.

Everything else is `Unreadable`, with a reason for people: another version, broken JSON, the conflicts of a merge. Nobody may take that for "no package has changed".

## What counts as different

- The version, or the place of a package that comes from no registry: a patch, a Git commit, a file.
- Any package behind it. `through` names those, the nearest first.
- Two files of different formats can be compared.

The checksum doesn't count, and neither does the address of a registry.

## Checks

`tests/formats.rs` has a small project in each format, with the same updates.
