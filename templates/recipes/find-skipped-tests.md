---
anchor: global
category: Smells & quality
actions:
  - type: review-test-status
    description: "`only` is a red flag (it can stop the other tests from running). `skipped` and `todo` are tests that don't run. `conditional` runs or not, depending on the condition."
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

**`.only` is the alarm bell** — a single `it.only` left in a committed test silently disables every other test in its file. Filter for it specifically:

```sql
SELECT * FROM test_suites WHERE is_only = 1;
```

Not listed: a skip that a test makes while it runs, such as Playwright's `test.skip(condition, reason)` inside the test body, and the tests inside a skipped `describe` (the `describe` itself is listed).

`skipped` and `todo` are usually intentional but accumulate as tech debt. Pair with git blame to find old skips that may be ready to revisit.
