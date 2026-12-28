---
"@stainless-code/codemap": minor
---

**`impact` lists who uses a component.** Until now it said "has no direct caller" for a React component, with the number of uses and the first place. Now every use without a call is a row with file, line and code, after the direct callers:

```text
$ codemap impact ManagedEventDialog --direction up
`ManagedEventDialog` has no direct caller. It is used without a call in 2 lines of 2 files.

Used without a call:
packages/platform/atoms/event-types/wrappers/EventTypePlatformWrapper.tsx
  352: <ManagedEventTypeDialog
apps/web/modules/event-types/components/EventTypeWebWrapper.tsx
  35: () => import("@calcom/features/eventtypes/components/dialogs/ManagedEventDialog")
```

- **What counts:** `<Save />`, also under another name or as `<ui.Save />`, a function that is passed on (`list.map(save)`), and a component that loads on demand. For a default export, codemap knows React's `lazy`, `next/dynamic` and `@loadable/component` (not with `resolveComponent`, which can pick another export). `import("./x").then((m) => m.Save)` counts everywhere.
- **A wrapper of your own** around `import()` stays under `Not checked`, because codemap can't tell what it takes from the file. Every line is named there now, not only the first.
- **`impact` doesn't follow a use.** For `const Page = lazy(() => import("./page"))`, ask for `Page` to see who shows it.
- **`changes`** counts such a default export as used in that file, and no longer as "unknown in 1 file that takes the whole module".
- **`unimported-exports`** does the same, so the other exports of that file can be in its list now.

In 27 questions about components of cal.com, all 41 uses are listed. In 0.16.0 it was none.

What changes for scripts:

- **`summary.nodes` grows, because it counts these rows too. If a gate of yours checks that number, it can turn red without a change in your code.** `summary.uses_without_call` has their number: subtract it to get the old value.
- The rows have the new `edge` `used_by`, the line of the use in `line_start` and its `code`. When `--limit` cuts the list, callers come first.
- `not_checked.passed_on` only has functions behind the one you asked for.
