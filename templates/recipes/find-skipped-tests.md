---
anchor: global
category: Duplication, size & code shape
actions:
  - type: inspect-test-status
    description: "Test declarations that do not always run, by `status`: `only` (focused), `skipped`, `todo`, or `conditional` on the surrounding code."
---

Skipped, focused, and todo test declarations when checking which tests will run.

`status` is one of:

- `only`: `.only`.
- `skipped`: `.skip`, `.fixme`, `xit`, `xtest`, `xdescribe`.
- `todo`: `.todo`.
- `conditional`: `.skipIf(…)` or `.runIf(…)`. The test runs or not, depending on the condition.

The modifier can sit anywhere in the chain (`test.describe.skip`, `it.concurrent.skip`, `it.skip.each(…)`). A title that isn't a string is listed only in a test file (by its name or folder, or because it imports a test framework), and shown as its source text.

```bash
codemap query --recipe find-skipped-tests
```

`.only` focuses one test; the other tests in the file do not run. Filter for it specifically:

```sql
SELECT * FROM test_suites WHERE is_only = 1;
```

Not listed: a skip that a test makes while it runs, such as Playwright's `test.skip(condition, reason)` inside the test body, and the tests inside a skipped `describe` (the `describe` itself is listed).
