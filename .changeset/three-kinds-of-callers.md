---
"@stainless-code/codemap": minor
---

**Three kinds of callers are no longer missing or wrong.**

- **A method that a subclass overrides:** `impact` on the method of the base class said "codemap knows of no missing one", although other code calls the version of the subclass. These calls don't run the method you asked about, so they still aren't callers, but the answer now says where they are. It does the same for a member of an interface and the classes that implement it:

  ```text
  $ codemap impact readHistory --in src/base.ts --direction up
  `readHistory` has no direct caller.
  No missing caller was found, but 3 calls of its version `Repository.readHistory` in src/repo.ts:12 aren't listed, first src/history.ts:8 (`not_checked`).
  ```

  JSON has them in `not_checked.own_versions`.

- **A function in a class field, as in `paste = wrap(() => insert())`:** who calls `paste` is now a caller of `insert`, and who only creates the class no longer is. In `calls`, `caller_name` is `paste` instead of the class, so `trace`, `explore` and your own SQL see it too. Code that runs when the object is created, as in `total = count()`, still belongs to the class.

- **An object of type `Pick<Store, "save">`, `Omit<…>`, `Partial<…>`, `Required<…>`, `Readonly<…>` or `NonNullable<…>`:** a call on it leads to the method of `Store`, also with something added, as in `Pick<Store, "save"> & { id: string }`. Which names `Pick` and `Omit` take or leave out isn't read, because TypeScript already refuses a call of a name that isn't there. `find-symbol-references` left these calls out without a word, and `impact` named them only as possible.
