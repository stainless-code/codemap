/**
 * What a release means for the person who updates, in a few words. A release without an
 * entry here takes the first sentence of its own notes, so a new one is never missing.
 */
export interface Note {
  headline: string;
  points?: readonly string[];
  /** What to change, or to look at, when you come from an older version. */
  before?: readonly string[];
}

export const NOTES: Readonly<Record<string, Note>> = {
  "0.17.0": {
    headline: "Answers say how sure they are",
    points: [
      "`impact` first says in words how many callers there are and how sure that is, and then shows the code of each call.",
      "It lists who uses a component, too.",
      "`unreached-files` lists the code files that no entry file leads to.",
      "From a subfolder, Codemap uses the index of the project around it.",
    ],
    before: [
      '`codemap query "…" --ci` ignored `--ci` and was always green. Now it checks, so a CI step may turn red.',
    ],
  },
  "0.16.0": {
    headline: "Find a text, and the function around it",
    points: [
      "`codemap search` finds a text in all your files and names the function around each hit.",
      "`impact` follows many more calls, and says when its list may not be complete.",
      "The GitHub Action writes one comment on a pull request and keeps it up to date.",
      "A new Git worktree starts with the index of another one.",
    ],
    before: [
      "Set up your agents once more: `codemap agents uninstall`, then `codemap agents install`.",
      "Gates count cycles and groups, not rows. Run `codemap gate` once and lower `max`.",
      "Some commands are gone, such as `audit`, `snippet` and `validate`. The error says what to use.",
    ],
  },
  "0.15.0": {
    headline: "Two gates to start with",
    points: [
      "`codemap gate --init` proposes two: one fails for a new import cycle, one warns about a new complex function.",
      "`codemap changes` names packages that came or went, and code that lost its last use.",
      "An answer right after an edit knows about the edit.",
    ],
    before: [
      "Gates count every row, not only the first 50. Run `codemap gate` once and raise `max` where it needs it.",
      "Extra fields in `POST /tool/{name}` are an error now. Remove them.",
    ],
  },
  "0.14.1": {
    headline: "A gate for new code reports only what is new",
    before: [
      "Save the baselines of `large-functions`, `churn-complexity`, `functions-by-cognitive-complexity` and `symbols-by-crap-score` again.",
    ],
  },
  "0.14.0": {
    headline: "What does this change touch?",
    points: [
      "`codemap changes --base main` lists what a branch changed, where each piece is used and which test reaches it.",
      "Limits come from the base branch, so a pull request can’t loosen its own.",
      "“Not measured” is no longer shown as 0.",
    ],
    before: [
      "Eight recipes and three commands have a new name. An old name fails and tells you the new one.",
    ],
  },
  "0.13.1": { headline: "Works in one package of a monorepo" },
  "0.13.0": {
    headline: "Codemap knows who calls what",
    points: [
      "Nearly every call is recorded, and leads to the method of the class or interface.",
      "`rename` tells two things with one name apart, and lists what it can’t read.",
      "Imports between the packages of a monorepo work without an install.",
    ],
    before: [
      "31 recipe names are gone. A gate that uses one no longer runs.",
      "`impact` finds many more callers than before, and so may your gates.",
    ],
  },
  "0.12.0": {
    headline: "The index keeps itself up to date",
    points: [
      "A question builds or updates the index by itself.",
      "Projects with more than 100,000 files work.",
      "`codemap gate` checks your own limits in CI.",
      "You can install it without Node.",
    ],
    before: [
      "Codemap needs Node 22.14 or newer.",
      "If you use the GitHub Action at an older version, update it too.",
    ],
  },
};
