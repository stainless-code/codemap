import { mergeParams, parseParamsCli } from "../application/recipe-params.js";
import type { RecipeParamValues } from "../application/recipe-params.js";

const RENAME_RECIPE_ID = "rename-preview";

const APPLY_BOOLEAN_FLAGS = new Set([
  "--dry-run",
  "--yes",
  "--force",
  "--json",
  "--until-empty",
]);

export function formatParamsCli(params: RecipeParamValues): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${key}=${String(params[key])}`)
    .join(",");
}

export type RenameAliasResult =
  | { kind: "rewrite"; argv: string[] }
  | { kind: "error"; message: string };

function renameError(message: string): RenameAliasResult {
  return { kind: "error", message };
}

function readFlagOperand(
  flag: string,
  token: string,
  tail: string[],
  index: number,
): { value: string | undefined; nextIndex: number } | null {
  if (token === flag) {
    return { value: tail[index + 1], nextIndex: index + 2 };
  }
  const prefix = `${flag}=`;
  if (token.startsWith(prefix)) {
    const value = token.slice(prefix.length);
    return { value: value === "" ? undefined : value, nextIndex: index + 1 };
  }
  return null;
}

export function resolveRenameAlias(rest: string[]): RenameAliasResult | null {
  if (rest[0] !== "rename") return null;

  const tail = rest.slice(1);
  let params: RecipeParamValues | undefined;
  const positionals: string[] = [];
  const applyTail: string[] = [];
  let i = 0;

  while (i < tail.length) {
    const a = tail[i]!;
    const given = readFlagOperand("--params", a, tail, i);
    if (given !== null) {
      if (given.value === undefined || given.value.startsWith("-")) {
        return renameError(
          'codemap rename: "--params" requires a value (old=…,new=…).',
        );
      }
      params = mergeParams(params, parseParamsCli(given.value));
      i = given.nextIndex;
      continue;
    }
    const defineIn = readFlagOperand("--define-in", a, tail, i);
    if (defineIn !== null) {
      if (defineIn.value === undefined || defineIn.value.startsWith("-")) {
        return renameError(
          'codemap rename: "--define-in" requires a file path.',
        );
      }
      params = mergeParams(params, { define_in: defineIn.value });
      i = defineIn.nextIndex;
      continue;
    }
    const defineLine = readFlagOperand("--define-line", a, tail, i);
    if (defineLine !== null) {
      if (!/^[1-9]\d*$/.test(defineLine.value ?? "")) {
        return renameError(
          'codemap rename: "--define-line" requires a line number.',
        );
      }
      params = mergeParams(params, { define_line: defineLine.value! });
      i = defineLine.nextIndex;
      continue;
    }
    const inFile = readFlagOperand("--in-file", a, tail, i);
    if (inFile !== null) {
      if (inFile.value === undefined || inFile.value.startsWith("-")) {
        return renameError(
          'codemap rename: "--in-file" requires a path prefix.',
        );
      }
      params = mergeParams(params, { in_file: inFile.value });
      i = inFile.nextIndex;
      continue;
    }
    const kind = readFlagOperand("--kind", a, tail, i);
    if (kind !== null) {
      if (kind.value === undefined || kind.value.startsWith("-")) {
        return renameError('codemap rename: "--kind" requires a symbol kind.');
      }
      params = mergeParams(params, { kind: kind.value });
      i = kind.nextIndex;
      continue;
    }
    const maxPasses = readFlagOperand("--max-passes", a, tail, i);
    if (maxPasses !== null) {
      if (maxPasses.value === undefined || maxPasses.value.startsWith("-")) {
        return renameError(
          'codemap rename: "--max-passes" requires a positive integer.',
        );
      }
      applyTail.push("--max-passes", maxPasses.value);
      i = maxPasses.nextIndex;
      continue;
    }
    const commit = readFlagOperand("--commit", a, tail, i);
    if (commit !== null) {
      if (commit.value === undefined || commit.value.startsWith("-")) {
        return renameError(
          'codemap rename: "--commit" requires a message string.',
        );
      }
      applyTail.push("--commit", commit.value);
      i = commit.nextIndex;
      continue;
    }
    if (APPLY_BOOLEAN_FLAGS.has(a)) applyTail.push(a);
    else if (a.startsWith("-")) {
      return renameError(
        `codemap rename: unknown option "${a}". Run \`codemap rename --help\` for usage.`,
      );
    } else positionals.push(a);
    i++;
  }

  if (positionals.length > 2) {
    return renameError(
      `codemap rename: unexpected argument "${positionals[2]}".`,
    );
  }

  for (const p of positionals) {
    if (p.startsWith("old=") || p.startsWith("new=")) {
      return renameError(
        "codemap rename: use --params old=…,new=… instead of positional key=value tokens.",
      );
    }
  }

  const paramsHadOldNew =
    params !== undefined &&
    params.old !== undefined &&
    params.new !== undefined;

  if (positionals.length === 2) {
    if (paramsHadOldNew) {
      return renameError(
        "codemap rename: cannot mix --params old=/new= with positional <old> <new>.",
      );
    }
    params = mergeParams(params, {
      old: positionals[0]!,
      new: positionals[1]!,
    });
  }

  const hasOldNew =
    params !== undefined &&
    params.old !== undefined &&
    params.new !== undefined;

  if (hasOldNew && params !== undefined) {
    const oldStr = String(params.old);
    const newStr = String(params.new);
    if (oldStr === "" || newStr === "") {
      return renameError(
        "codemap rename: old and new must be non-empty strings.",
      );
    }
  }

  if (positionals.length === 1) {
    if (hasOldNew) {
      return renameError(
        `codemap rename: unexpected argument "${positionals[0]}".`,
      );
    }
    return renameError(
      "codemap rename: requires <old> and <new> (or pass old=/new= via --params).",
    );
  }

  if (params === undefined || !hasOldNew) {
    return renameError(
      "codemap rename: requires <old> and <new> (or pass old=/new= via --params).",
    );
  }

  return {
    kind: "rewrite",
    argv: [
      "apply",
      RENAME_RECIPE_ID,
      "--params",
      formatParamsCli(params),
      ...applyTail,
    ],
  };
}

export function printRenameAliasHelp(): void {
  console.log(`Usage:
  codemap rename <old> <new> [--define-in <file_path> [--define-line <n>]] [--in-file <prefix>] [--kind <k>] [apply flags...]
  codemap rename --params old=<old>,new=<new>[,define_in=<file_path>] [apply flags...]

Alias for \`codemap apply rename-preview\` — homonym-safe renames pass \`--define-in\`
to anchor the file where the symbol is defined; when that file has several definitions
of the name, the rename stops and lists them, and \`--define-line\` picks one.
\`--in-file\` only narrows output row paths.

The rename stops with an error, and changes nothing, when the new name is not
valid or already used there, when the old name is unknown, for class members
and exported members of a namespace, and when the file with the definition has
a syntax error. Uses that are left
alone (dynamic imports, nested namespaces, JSDoc types, …) are listed by file
and line, and so are the lines with the name in .vue, .svelte, .astro and .mdx
files, which codemap does not edit. Comments, strings and obj[name] are not
checked.

Apply flags pass through: --dry-run, --yes, --force, --json, --until-empty,
--max-passes N, --commit "<msg>".

Examples:
  codemap rename usePermissions useAccess --kind function --dry-run
  codemap rename helper worker --define-in src/lib/helper-module.ts --yes
  codemap rename --params old=foo,new=bar,define_in=src/a.ts --dry-run

Run \`codemap apply --help\` for executor details.`);
}
