import { styleText } from "node:util";

import type { SearchRequest } from "../application/text-search";
import { SEARCH_ARGS } from "../application/text-search-args";
import { SECTIONS } from "../application/text-search-choice";
import { formatSearchResult } from "../application/text-search-format";
import { searchText } from "../application/text-search-process";
import { getCodemapConfig } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitErrorMaybeJson } from "./show-snippet-render";
import { splitFlag } from "./split-flag";

const COMMAND = "codemap search";

export function printSearchCmdHelp(): void {
  console.log(`Usage: ${COMMAND} <text>... [options]

Find every line that contains a text, and the function it is in. Reads the
files as they are now, also those that aren't in the index: .env, .vue, .html.
Needs no index and no setup.

Several texts find the lines with any of them. A text is taken as it is; quote
it for your shell. Files that Git ignores and binary files are not searched.
Outside of a Git repository .gitignore isn't read. The last line of the answer
says what else was left out.

Options:
  --regex        The texts are JavaScript regular expressions.
  -i             Any case.
  -w             Whole words only.
  --in <path>    A folder, a file, or a pattern: packages/core, '*.vue',
                 'src/**/*.test.ts'.
  --only <s>     One section: code, tests or other.
  -C <N>         N lines before and after each hit.
  --limit <N>    At most N hits, -1 for all. Without it up to 50 are all
                 shown, and of more hits a short choice.
  --json         JSON with the same hits.
  --help, -h     Show this help.

Order: code, tests, other files, each by path and line. The first hit is not the
most important one. The first line always has the full number, and what isn't
shown is counted per folder.

A text that starts with "-" goes after "--".

Examples:
  ${COMMAND} 'Cannot read'
  ${COMMAND} localStorage --only code --in packages/core
  ${COMMAND} --regex '\\bdebounce\\('
  ${COMMAND} -- --with-tests
`);
}

type SearchRun = SearchRequest & { json: boolean };

function readNumber(
  value: string | undefined,
  { min }: { min: number },
): number | undefined {
  const number = Number(value ?? Number.NaN);
  return Number.isInteger(number) && number >= min ? number : undefined;
}

export function parseSearchRest(
  rest: string[],
):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | ({ kind: "run" } & SearchRun) {
  const error = (message: string) => ({
    kind: "error" as const,
    message: `${COMMAND}: ${message}`,
  });
  const texts: string[] = [];
  const run: SearchRun = { texts, json: false };
  for (let i = 1; i < rest.length; i++) {
    const argument = rest[i]!;
    if (argument === "--") {
      texts.push(...rest.slice(i + 1));
      break;
    }
    if (!argument.startsWith("-") || argument === "-") {
      texts.push(argument);
      continue;
    }
    const [flag, inline] = splitFlag(argument);
    if (flag === "--help" || flag === "-h") return { kind: "help" };
    if (flag === "--json") run.json = true;
    else if (flag === "--regex") run.regex = true;
    else if (flag === "-i") run.ignoreCase = true;
    else if (flag === "-w") run.wholeWord = true;
    else if (flag === "--in") {
      run.inPath = inline ?? rest[++i];
      if (!run.inPath) return error(`"--in" ${SEARCH_ARGS.in.needs}`);
    } else if (flag === "--only") {
      const value = inline ?? rest[++i];
      run.only = SECTIONS.find((section) => section === value);
      if (!run.only) return error(`"--only" ${SEARCH_ARGS.only.needs}`);
    } else if (flag === "-C") {
      run.context = readNumber(rest[++i], SEARCH_ARGS.context);
      if (run.context === undefined) {
        return error(`"-C" ${SEARCH_ARGS.context.needs}`);
      }
    } else if (flag === "--limit") {
      run.limit = readNumber(inline ?? rest[++i], SEARCH_ARGS.limit);
      if (run.limit === undefined) {
        return error(`"--limit" ${SEARCH_ARGS.limit.needs}`);
      }
    } else {
      return error(
        `unknown option "${flag}". To search for it: ${COMMAND} -- '${argument}'. All options: ${COMMAND} --help.`,
      );
    }
  }
  if (texts.length === 0) {
    return error(SEARCH_ARGS.texts.needs);
  }
  return { kind: "run", ...run };
}

export async function runSearchCmd(
  opts: SearchRun & {
    root: string;
    configFile: string | undefined;
    stateDir?: string | undefined;
  },
): Promise<void> {
  try {
    await bootstrapCodemap({ ...opts, readOnly: true });
    const result = await searchText(getCodemapConfig(), opts);
    console.log(
      opts.json
        ? JSON.stringify(result)
        : formatSearchResult(result, opts, {
            path: (text) => styleText("bold", text),
            match: (text) => styleText(["bold", "red"], text),
          }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitErrorMaybeJson(`${COMMAND}: ${message}`, opts.json);
  }
}
