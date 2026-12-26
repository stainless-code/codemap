---
anchor: global
category: Code shape
identity:
  - file_path
  - kind
  - name
  - status
actions:
  - type: review-test-status
    description: "`only`: the other tests of the file may not run. `skipped` and `todo`: this test doesn't run. `conditional`: it runs or not, depending on the condition."
---

Skipped, focused, and todo test declarations when checking which tests will run.

`status` is one of:

- `only`: `.only`. The other tests of the file, or of the whole run, are left out, depending on the framework.
- `skipped`: `.skip`, `.fixme`, `xit`, `xtest`, `xdescribe`.
- `todo`: `.todo`.
- `conditional`: `.skipIf(…)` or `.runIf(…)`. The test runs or not, depending on the condition.

The modifier can sit anywhere in the chain (`test.describe.skip`, `it.concurrent.skip`, `it.skip.each(…)`). A title that isn't a string is listed only in a test file (by its name or folder, or because it imports a test framework), and shown as its source text.

```bash
codemap query --recipe find-skipped-tests
```

Not listed: a skip that a test makes while it runs, such as Playwright's `test.skip(condition, reason)` inside the test body, and the tests inside a skipped `describe` (the `describe` itself is listed).
