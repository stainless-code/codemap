/** The questions of the recipe catalog, in its order. Everything else in it comes from the recipe files. */
interface Entry {
  question: string;
  /** What the reader has to know before the first run. */
  note?: string;
}

interface Group {
  title: string;
  /** An older address of the group that other pages link to. */
  anchor?: string;
  intro?: string;
  recipes: Record<string, Entry>;
}

const NEEDS_COVERAGE =
  "Load a [coverage report](/guides/coverage-churn) first.";
const NEEDS_CLONES =
  'Needs `{ "clones": { "enabled": true } }` in the [settings](/reference/config).';

export const recipeGroups: Group[] = [
  {
    title: "Who uses it?",
    intro:
      "For the callers of a function, start with `codemap impact <name>`. It also says when a caller may be missing. [Who uses this?](/guides/who-uses-this)",
    recipes: {
      "find-call-sites": { question: "On which lines is a function called?" },
      "find-symbol-references": {
        question: "Where is exactly this definition used?",
        note: "Other things with the same name are left out. When Codemap can't tie a use to the definition, a message says how many there are.",
      },
      "find-references": {
        question: "Where does a name stand, whatever it means?",
      },
      "find-import-sites": { question: "Where is a name imported?" },
      "importers-of-file": { question: "Which files import this file?" },
      "find-jsx-usages": { question: "Where is a component or tag used?" },
      "call-path": { question: "How does one function reach another?" },
      "find-text": {
        question: "Where does a text stand, in any file?",
        note: "For a quick look, `codemap search <text>` is shorter.",
      },
    },
  },
  {
    title: "What is unused or outdated?",
    anchor: "usage--boundaries",
    intro:
      "Three checks [before you delete](/guides/unused-code#before-you-delete) something.",
    recipes: {
      "unimported-exports": { question: "Which exports does nobody import?" },
      "exported-functions-without-callers": {
        question: "Which exported functions does nobody call?",
      },
      "unreached-files": { question: "Which files does nothing use?" },
      "unread-enum-members": {
        question: "Which enum members does nothing read?",
      },
      "unused-imports": {
        question: "Which imported names does a file not use?",
      },
      "package-mismatches": {
        question: "Which packages are unused, or used and not declared?",
      },
      "deprecated-symbols": {
        question: "What is marked as deprecated, and is it still used?",
      },
    },
  },
  {
    title: "How do the files hang together?",
    recipes: {
      "fan-in": { question: "Which files do most others import?" },
      "fan-out": { question: "Which files import the most others?" },
      "circular-imports": {
        question: "Which files import each other?",
        note: "How to read it, and find the import to cut: [Import cycles](/guides/import-cycles).",
      },
      "rule-violations": {
        question: "Which imports or calls break our rules?",
        note: "The rules are yours: [Rules for imports](/guides/import-rules).",
      },
      "public-api": { question: "What does a file or package export?" },
      "find-export-sites": {
        question: "Where is a name exported, and where does it come from?",
      },
      "find-barrel-files": {
        question: "Which files only pass exports on?",
      },
      "find-dynamic-imports": {
        question: "What is loaded only when it is needed?",
      },
      "package-usage": { question: "Which packages do we use, and where?" },
    },
  },
  {
    title: "Types, parameters and tags",
    recipes: {
      "type-descendants": { question: "What extends or implements a type?" },
      "type-ancestors": {
        question: "What does a type extend or implement?",
      },
      "find-by-param-type": {
        question: "Which functions take a value of this type?",
      },
      "find-decorator-usage": { question: "Where are decorators used?" },
      "visibility-tags": {
        question: "What is tagged as internal, private, alpha or beta?",
      },
    },
  },
  {
    title: "What is big or complex?",
    recipes: {
      "large-functions": { question: "Which functions are the longest?" },
      "functions-by-cognitive-complexity": {
        question: "Which functions branch and nest the most?",
      },
      "files-largest": { question: "Which files are the longest?" },
      "churn-complexity": {
        question: "Which complex files change often?",
        note: "It reads the Git history.",
      },
    },
  },
  {
    title: "What is tested?",
    intro:
      "The tests to run for a change are `codemap affected`. [Which tests do I run?](/guides/tests-to-run)",
    recipes: {
      "symbols-by-crap-score": {
        question: "Which functions are complex and barely tested?",
        note: NEEDS_COVERAGE,
      },
      "exports-by-coverage": {
        question: "Which exported functions do the tests reach least?",
        note: NEEDS_COVERAGE,
      },
      "files-by-coverage": {
        question: "Which files do the tests reach least?",
        note: NEEDS_COVERAGE,
      },
      "files-by-untested-churn": {
        question: "Which files change often and are badly tested?",
        note: `It reads the Git history. ${NEEDS_COVERAGE}`,
      },
      "tests-by-file": { question: "How many tests does each file have?" },
      "find-skipped-tests": {
        question: "Which tests are skipped, or run alone with `.only`?",
      },
    },
  },
  {
    title: "What is copied?",
    intro: "With examples: [Copied code](/guides/copied-code).",
    recipes: {
      duplicates: { question: "Which functions have the same body?" },
      clones: {
        question: "Which blocks of code were copied?",
        note: NEEDS_CLONES,
      },
      "copies-of-file": {
        question: "Where else is the code of this file?",
        note: NEEDS_CLONES,
      },
      "files-by-duplicated-tokens": {
        question: "Which files have the most copied code?",
        note: NEEDS_CLONES,
      },
    },
  },
  {
    title: "Errors, waiting, logging and settings",
    recipes: {
      "find-swallowed-errors": {
        question: "Which `catch` blocks do nothing with the error?",
      },
      "find-await-in-loop": { question: "Where does a loop wait each time?" },
      "find-console-calls": { question: "Where is `console` called?" },
      "env-var-audit": {
        question: "Which environment variables does the code read?",
      },
    },
  },
  {
    title: "Change code",
    intro:
      "The rows of these recipes are edits, and so are those of [`unused-imports`](#unused-imports). `codemap query` only shows them. `codemap apply <recipe>` writes them. [Change code everywhere](/guides/change-code) has examples.",
    recipes: {
      "rename-preview": {
        question: "Rename a function, class, type or constant",
        note: "`codemap rename <old> <new>` is shorter. [Rename](/guides/rename)",
      },
      "migrate-deprecated": {
        question: "Replace a deprecated name with another one",
      },
      "migrate-import-source": {
        question: "Import from another file or package",
      },
      "migrate-jsx-prop": { question: "Rename a prop of a component" },
    },
  },
  {
    title: "The index itself",
    recipes: {
      "index-summary": {
        question: "How much is in the index, and how much is unknown?",
      },
    },
  },
];
