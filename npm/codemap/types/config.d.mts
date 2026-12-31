// Written by `just types` from the Rust program. Don't change it by hand.

/** The settings in `.codemap/config.json`, `config.ts` or `config.js`. */
export interface CodemapUserConfig {
  /** Limits that `codemap gate` checks. Each is a recipe or a query whose rows are counted. */
  gates?: ({
    /** Its name in the answer. Each gate has another one. */
    name: string;
    /** The recipe that it asks. Either this or `sql`. */
    recipe?: string;
    /** Values for the parameters of the recipe. */
    params?: Record<string, string | number | boolean>;
    /** The query that it asks. Either this or `recipe`. */
    sql?: string;
    /** Which rows count: all, those that are not in the base, or those in changed files. Default: `all`. */
    scope?: "all" | "introduced" | "changed";
    /** How many rows are fine. Default: 0. */
    max?: number;
    /** Only an `error` makes the command fail. */
    level: "error" | "warning" | "note";
    /** What to do when it fails. */
    message?: string;
  })[];
  /** The project folder. Default: found by codemap. */
  root?: string;
  /** Where the index is. Default: `.codemap/index.db`. */
  databasePath?: string;
  /** Patterns of the files to read, from the project folder. They replace the default ones. */
  include?: string[];
  /** Names of folders to leave out, also when Git tracks their files. They replace the default ones. */
  excludeDirNames?: string[];
  /** Leaves out minified code and bundled tools. Default: `true`. */
  skipBundledFiles?: boolean;
  /** One `tsconfig.json` for the imports of all files, or `null` for no aliases. Default: the nearest one of each file. */
  tsconfigPath?: string | null;
  /** Finds copied code. */
  clones?: {
    /** Default: `false`, because the index gets larger and each update takes longer. */
    enabled?: boolean;
    /** The shortest copy, in words and signs of the code. Default: 40. */
    minTokens?: number;
    /** There is no other one yet. */
    mode?: "strict";
  };
  /** Updates the index before each answer. Default: `true`. */
  autoIndex?: boolean;
  /** How long an answer waits for an update that is running, in milliseconds. Default: 30000. */
  watchSyncTimeoutMs?: number;
  /** Remembers in the index when each recipe ran. Default: `true`. */
  recipeRecency?: boolean;
  /** Reads Python files. Default: `true`. */
  python?: boolean;
  /** Reads Go files. Default: `true`. */
  go?: boolean;
  /** Tests that read files instead of importing them, for `codemap affected`. */
  testReads?: ({
    /** The test file, from the project folder. */
    test: string;
    /** Patterns of the files that it reads. `*` matches `/` too. */
    globs: string[];
  })[];
  /** Patterns of files that something loads without an import, such as a framework. `*` matches `/` too. */
  entryFiles?: string[];
  /** What is counted in the Git history. */
  churn?: {
    /** After so many days, a commit counts half. Default: 90. */
    halfLifeDays?: number;
    /** Counts only commits after this one. Default: the whole history. */
    since?: string;
    /** Counts added and removed lines too. Default: `false`, because Git then compares every version of every file. */
    lines?: boolean;
    /** A JSON file in place of the Git history. */
    file?: string;
  };
  /** What `codemap apply` may do. */
  apply?: {
    /** The recipes that it may write with `--yes`. Default: all that are marked as safe. */
    autoApplyRecipes?: string[];
  };
  /** Folders that must not import each other, for the recipe `rule-violations`. `*` matches `/` too. */
  boundaries?: ({
    /** Its name in the answer. Each entry has another one. */
    name: string;
    /** Files that import. */
    from_glob: string;
    /** Files that they must not import. */
    to_glob: string;
    /** `allow` has no effect yet. Default: `deny`. */
    action?: "deny" | "allow";
  })[];
  /** Packages and calls that you do not want, for the recipe `rule-violations`. `*` matches `/` too. */
  rules?: ({
    /** An import that you do not want. */
    kind: "banned-import";
    /** Its name in the answer. */
    name: string;
    /** Only in these files. Default: everywhere. */
    from?: string;
    /** The package or file, such as `lodash*`. */
    source: string;
    /** What to say to whoever breaks the rule. */
    message?: string;
  } | {
    /** A call that you do not want. */
    kind: "banned-call";
    /** Its name in the answer. */
    name: string;
    /** Only in these files. Default: everywhere. */
    from?: string;
    /** The function, such as `console.debug`. */
    callee: string;
    /** What to say to whoever breaks the rule. */
    message?: string;
  })[];
  /** Address of a JSON schema, for your editor. Codemap ignores it. */
  "$schema"?: string;
}
