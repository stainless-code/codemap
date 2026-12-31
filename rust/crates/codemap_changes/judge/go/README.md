# Judge for Go in `changes`

`JUDGE` is an empty folder with the projects in `p/<name>`, and `decl` in it is `go build -o $JUDGE/decl decl.go`. The script changes and commits in there, so use clones of your own.

`changes-judge.py <codemap> <project> <commits> <functions>` asks twice:

- **Real commits:** which declarations were added, changed, moved or removed, against `go/ast`. Test files are left out.
- **Deleted functions:** who still uses them, against the files with new errors of `go vet`. It often stops at the first error of a package.

The last results, from 31 December 2026:

- **`changes`:** all 187 declarations in 30 commits of bbolt and afero, and one more that was only wrapped differently.
- **Deleted functions:** 20 of 20 were seen. Of the 13 files with errors, 11 were named as users. The other two need the method through an interface, and `changes` names that interface.
