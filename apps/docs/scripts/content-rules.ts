/** The rules for the texts in `content/`, each as a function from a page to its problems. */

export interface Page {
  /** Address below `/codemap`, such as `/guides/gates`. */
  route: string;
  title: string;
  description: string;
  /** Replaces the title in search results. */
  seoTitle?: string;
  body: string;
}

/** Written by `docs:api`, so it isn't there in every checkout. */
export const GENERATED_PAGE = "/reference/api/modules";

export interface Recipe {
  id: string;
  params: string[];
}

export interface Cli {
  /** Text of `codemap --help`. */
  help: string;
  /** Text of `codemap <command> --help`, by command, also `query batch`. */
  commands: Map<string, string>;
  recipes: Recipe[];
}

const TITLE_LENGTH = { min: 15, max: 65 };
const DESCRIPTION_LENGTH = { min: 80, max: 160 };
const SENTENCE_WORDS = 35;
const PARAGRAPH_WORDS = 90;
export const GUIDE_WORDS = 900;

const LANGUAGES = /\b(?:TypeScript|JavaScript|TS|JS)\b/;
const UNCLEAR_WORDS =
  /\b(?:substrates?|envelopes?|blast[- ]radius|predicate-as-api|provenance|surfaces?|twins?|posture|blazing\w*|seamless\w*|powerful)\b/gi;

/** Tables in a generated part come from files that the program ships, with rules of their own. */
const GENERATED = /\{\/\* generated:[\s\S]*?\{\/\* end \*\/\}/g;

const FENCE = /^( {0,3})(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)^\1\2[ \t]*$/gm;

export function headProblems(page: Page): string[] {
  const { title, description, seoTitle } = page;
  const problems: string[] = [];
  for (const text of new Set([title, seoTitle ?? title])) {
    if (text.length < TITLE_LENGTH.min || text.length > TITLE_LENGTH.max) {
      problems.push(
        `the title "${text}" has ${text.length} characters, not ${TITLE_LENGTH.min} to ${TITLE_LENGTH.max}`,
      );
    }
  }
  if (
    description.length < DESCRIPTION_LENGTH.min ||
    description.length > DESCRIPTION_LENGTH.max
  ) {
    problems.push(
      `the description has ${description.length} characters, not ${DESCRIPTION_LENGTH.min} to ${DESCRIPTION_LENGTH.max}`,
    );
  }
  const language = `${title} ${seoTitle ?? ""} ${description}`.match(LANGUAGES);
  if (language) {
    problems.push(
      `title or description names ${language[0]}: Codemap isn't made for one language`,
    );
  }
  return problems;
}

/** The text a reader sees as sentences: no code, link targets, components or directives. */
function proseOf(body: string): string {
  return body
    .replace(GENERATED, (part) => part.replace(/^\| .*$/gm, ""))
    .replace(FENCE, "")
    .replace(/^import .*$/gm, "")
    .replace(/^:::.*$/gm, "")
    .replace(/<!--[\s\S]*?-->|\{\/\*.*?\*\/\}/g, "")
    .replace(/`[^`\n]*`/g, "code")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/<\/?[A-Za-z][^>]*>/g, "");
}

const wordsIn = (text: string): number =>
  text.split(/\s+/).filter((word) => /\w/.test(word)).length;

const startOf = (text: string): string =>
  `"${text.replace(/\s+/g, " ").trim().slice(0, 50)}…"`;

export function proseProblems(page: Page): string[] {
  const prose = proseOf(page.body);
  const problems: string[] = [];
  const text = `${page.title}\n${page.description}\n${prose}`;

  const dashes = text.match(/[—–]/g)?.length ?? 0;
  if (dashes > 0) problems.push(`${dashes} long dashes in the text`);
  const arrows = text.match(/→/g)?.length ?? 0;
  if (arrows > 0) problems.push(`${arrows} arrows (→) in the text`);

  const unclear = text.match(UNCLEAR_WORDS);
  if (unclear) {
    const words = new Set(unclear.map((word) => word.toLowerCase()));
    problems.push(`words that need an explanation: ${[...words].join(", ")}`);
  }

  const blocks = prose
    .split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.) )/)
    .filter((block) => !/^\s*(?:\||#)/.test(block));
  for (const block of blocks) {
    const words = wordsIn(block);
    if (words > PARAGRAPH_WORDS) {
      problems.push(`a paragraph of ${words} words: ${startOf(block)}`);
    }
    for (const sentence of block.split(/(?<=[.!?:]["*)]*)\s+/)) {
      const length = wordsIn(sentence);
      if (length > SENTENCE_WORDS) {
        problems.push(`a sentence of ${length} words: ${startOf(sentence)}`);
      }
    }
  }
  return problems;
}

export const guideWords = (page: Page): number => wordsIn(proseOf(page.body));

const RUNNER =
  /^(?:\$ )?(?:(?:npx|bunx|yarn|pnpm (?:exec|dlx)) (?:@stainless-code\/)?)?codemap(?=\s|$)/;

/** Every `codemap …` line of the code blocks, and every `codemap …` in the text. */
function commandLines(body: string): string[] {
  const blocks = [...body.matchAll(FENCE)].filter(
    ([, , , language]) =>
      !/^(?:sql|jsonc?|ya?ml|tsx?|jsx?|toml)\b/.test(language!),
  );
  const inBlocks = blocks.flatMap(([, , , , code]) =>
    code!.replace(/\\\n\s*/g, "").split("\n"),
  );
  const inText = [
    ...body.replace(FENCE, "").matchAll(/`((?:npx )?codemap [^`\n]+)`/g),
  ].map((match) => match[1]!);
  return [...inBlocks, ...inText]
    .map((line) => line.trim().replace(/\\\|/g, "|"))
    .filter((line) => RUNNER.test(line));
}

/** Words of the command itself: up to a pipe, a redirect, `&&`, `;` or a comment. */
function argumentsOf(line: string): string[] {
  const rest = line.replace(RUNNER, "");
  const words: string[] = [];
  for (const [, double, single, plain] of rest.matchAll(
    /"([^"]*)"|'([^']*)'|((?:[^\s"']|(?<==)["'][^"']*["'])+)/g,
  )) {
    if (plain && /^(?:[|>;#·…]|&&|2>)/.test(plain)) break;
    words.push(double ?? single ?? plain!);
  }
  return words;
}

const PASS_ON_TO_QUERY = new Set([
  "no-callers",
  "deprecated",
  "boundaries",
  "most-imported",
  "least-covered",
]);
const GLOBAL_OPTIONS = new Set([
  "--root",
  "--config",
  "--state-dir",
  "--help",
  "-h",
  "--version",
  "-V",
]);

const mentions = (help: string, option: string): boolean =>
  new RegExp(`(?<![\\w-])${option}(?![\\w-])`).test(help);

function recipeProblems(line: string, args: string[], recipes: Recipe[]) {
  const problems: string[] = [];
  const after = (option: string): string | undefined =>
    args[args.indexOf(option) + 1];
  const id = args.includes("--recipe")
    ? after("--recipe")
    : args.includes("--print-sql") && args[0] === "query"
      ? after("--print-sql")
      : undefined;
  if (id === undefined || /^[<…]/.test(id)) return problems;
  const recipe = recipes.find((candidate) => candidate.id === id);
  if (!recipe) return [`no recipe "${id}": ${line}`];
  for (const [index, arg] of args.entries()) {
    if (arg !== "--params") continue;
    const names = args[index + 1]!.split(/,(?=\w+=)/).map(
      (pair) => pair.split("=")[0]!,
    );
    for (const name of names) {
      if (!recipe.params.includes(name) && !/^[<…]/.test(name)) {
        problems.push(`the recipe "${id}" has no parameter "${name}": ${line}`);
      }
    }
  }
  return problems;
}

export function commandProblems(page: Page, cli: Cli): string[] {
  const own = [
    ...page.body.matchAll(/`\.codemap\/recipes\/([\w-]+)\.sql`/g),
  ].map((match) => ({
    id: match[1]!,
    params: [...page.body.matchAll(/^ +- name: (\w+)$/gm)].map(
      ([, name]) => name!,
    ),
  }));
  return commandLines(page.body).flatMap((line) => {
    const args = argumentsOf(line);
    const sql = args.findIndex((arg) => /^(?:SELECT|WITH)\b/i.test(arg));
    const late =
      sql === -1
        ? []
        : args.slice(sql + 1).filter((arg) => arg.startsWith("-"));
    if (args[0] === "query" && late.length > 0) {
      return [`${late[0]} has no effect after the SQL: ${line}`];
    }
    const both = args.slice(0, 2).join(" ");
    const first = args[0]?.startsWith("-") ? undefined : args[0];
    const command = cli.commands.has(both) ? both : first;
    if (command !== undefined && /^[<…]|:$/.test(command)) return [];
    if (command !== undefined && !cli.commands.has(command)) {
      return [`no command "${command}": ${line}`];
    }
    const help = [
      command === undefined ? cli.help : cli.commands.get(command)!,
      command !== undefined && PASS_ON_TO_QUERY.has(command)
        ? cli.commands.get("query")!
        : "",
      command === "rename" ? cli.commands.get("apply")! : "",
    ].join("\n");
    const end = args.indexOf("--");
    const unknown = (end === -1 ? args : args.slice(0, end))
      .flatMap((arg) => arg.match(/^--?[a-z][\w-]*/i) ?? [])
      .filter(
        (option) =>
          !GLOBAL_OPTIONS.has(option) &&
          !NOT_IN_HELP[command ?? "codemap"]?.includes(option) &&
          !mentions(help, option),
      )
      .map((option) => `"${command ?? "codemap"}" has no ${option}: ${line}`);
    return [
      ...unknown,
      ...recipeProblems(line, args, [...cli.recipes, ...own]),
    ];
  });
}

/** Options that work and that `--help` doesn't name. Take one out when the help has it. */
const NOT_IN_HELP: Record<string, string[]> = {
  codemap: ["--with-clones"],
  query: ["--ci"],
};

const optionsIn = (text: string): string[] =>
  [...text.matchAll(/(?<![\w-])--?[a-z][\w-]*/gi)].map(([option]) => option);

/** Every command has a heading, and the tables below it have exactly the options of its help. */
export function referenceProblems(page: Page, cli: Cli): string[] {
  const sections = new Map(
    page.body
      .split(/^## /m)
      .slice(1)
      .map((text) => [text.slice(0, text.indexOf("\n")), text]),
  );
  const commands = [["codemap", cli.help] as const, ...cli.commands];
  const missing = commands.flatMap(([name, help]) => {
    if (PASS_ON_TO_QUERY.has(name) || name === "version") {
      return page.body.includes(`\`codemap ${name}\``)
        ? []
        : [`doesn't name the command ${name}`];
    }
    const text = sections.get(name.split(" ")[0]!);
    if (text === undefined) return [`no heading for the command ${name}`];
    const forgotten = NOT_IN_HELP[name] ?? [];
    const options = [
      ...[...help.matchAll(/^ {2}(-.*?)(?: {2,}|$)/gm)].flatMap((match) =>
        optionsIn(match[1]!),
      ),
      ...forgotten,
    ];
    return [
      ...[...new Set(options)]
        .filter(
          (option) => !GLOBAL_OPTIONS.has(option) && !mentions(text, option),
        )
        .map((option) => `${name} doesn't name ${option}`),
      ...forgotten
        .filter((option) => mentions(help, option))
        .map(
          (option) =>
            `the help of ${name} names ${option} now: take it out of NOT_IN_HELP`,
        ),
    ];
  });
  const invented = [...sections].flatMap(([title, text]) => {
    const own = commands.filter(([name]) => name.split(" ")[0] === title);
    if (own.length === 0) return [];
    const known = own
      .map(([name, help]) => `${help} ${NOT_IN_HELP[name]?.join(" ") ?? ""}`)
      .join(" ");
    return [...text.matchAll(/^\| (.*?) \|/gm)]
      .flatMap(([, cell]) => [...cell!.matchAll(/`(-[^`]*)`/g)])
      .flatMap(([, code]) => optionsIn(code!))
      .filter((option) => !mentions(known, option))
      .map((option) => `${title} has no ${option}`);
  });
  return [...missing, ...invented];
}

/** `git clone --filter` */
const OF_OTHER_PROGRAMS = new Set(["--filter"]);

/** An option in the text that no command has. */
export function optionProblems(page: Page, cli: Cli): string[] {
  const known = [
    cli.help,
    ...cli.commands.values(),
    ...Object.values(NOT_IN_HELP).flat(),
  ].join("\n");
  return page.body
    .replace(FENCE, "")
    .replace(GENERATED, "")
    .split("`")
    .filter((code, index) => index % 2 === 1 && code.startsWith("-"))
    .flatMap(optionsIn)
    .filter(
      (option) => !OF_OTHER_PROGRAMS.has(option) && !mentions(known, option),
    )
    .map((option) => `no command has ${option}`);
}

/** One table that describes a JSON answer, and where in the answer its fields are. */
export interface Described {
  heading: string;
  at: string[];
  answers: unknown[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function valuesAt(value: unknown, path: string[]): unknown[] {
  if (Array.isArray(value))
    return value.flatMap((item) => valuesAt(item, path));
  if (path.length === 0) return [value];
  const [name, ...rest] = path as [string, ...string[]];
  if (!isObject(value) || !(name in value)) return [];
  const inner = value[name];
  return rest.length === 0 ? [inner] : valuesAt(inner, rest);
}

/** Fields that no real answer has, and objects whose own fields the text leaves out. */
export function fieldProblems(
  page: Page,
  { heading, at, answers }: Described,
): string[] {
  const section = page.body
    .split(/^##+ /m)
    .find((text) => text.startsWith(`${heading}\n`));
  const rows = [
    ...(section ?? "").matchAll(
      /^\|[^\n]*\b(?:JSON|Field)\b[^\n]*\n\| ---[^\n]*\n((?:\|[^\n]*\n)+)/gm,
    ),
  ].flatMap(([table, body]) => {
    const column = table
      .split("\n")[0]!
      .split(" | ")
      .findIndex((cell) => /JSON|Field/.test(cell));
    return body!
      .trim()
      .split("\n")
      .map((row) => ({ row, cell: row.split(" | ")[column]! }));
  });
  if (rows.length === 0) return [`no table of fields under "${heading}"`];
  return rows.flatMap(({ row, cell }) => {
    const names = [...cell.matchAll(/`([^`]+)`/g)].map(([, name]) => name!);
    return names.flatMap((name) => {
      const path = name.replaceAll("[]", "").split(".");
      const found = at.flatMap((start) =>
        answers.flatMap((answer) =>
          valuesAt(answer, [...start.split(".").filter(Boolean), ...path]),
        ),
      );
      if (found.length === 0)
        return [`no answer has the field ${name} (${heading})`];
      const inner = found.filter(isObject).flatMap(Object.keys);
      return inner.length > 0 &&
        !inner.some((key) => row.replace(cell, "").includes(`\`${key}\``))
        ? [
            `${name} is an object with ${[...new Set(inner)].join(", ")}, and the text names none of them (${heading})`,
          ]
        : [];
    });
  });
}

/** After an install into the project, the shell finds `npx codemap` and not `codemap`. */
export function runnerProblems(page: Page): string[] {
  const install = page.body.search(
    /^(?:npm (?:i|install|add)|(?:pnpm|yarn|bun) (?:i|install|add))(?!.* (?:-g|--global)\b) .*@stainless-code\/codemap/m,
  );
  if (install === -1) return [];
  return [...page.body.slice(install).matchAll(/^codemap .*$/gm)].map(
    ([line]) => `needs "npx" after an install into the project: ${line}`,
  );
}

const toNumbers = (version: string): number[] => version.split(".").map(Number);

export function versionProblems(page: Page, released: string): string[] {
  const [major = 0, minor = 0, patch = 0] = toNumbers(released);
  const needed = proseOf(page.body).matchAll(
    /\bcodemap\]?\s+(\d+\.\d+(?:\.\d+)?)\s+or\s+(?:later|newer)\b/gi,
  );
  return [...needed]
    .map((match) => match[1]!)
    .filter((version) => {
      const [a = 0, b = 0, c = 0] = toNumbers(version);
      return (a - major || b - minor || c - patch) > 0;
    })
    .map((version) => `needs Codemap ${version}, but ${released} comes next`);
}

export const linksIn = (body: string): string[] =>
  [
    ...body.replace(FENCE, "").matchAll(/(?:\]\(|href=")(\/[a-z][^)"#\s]*)/g),
  ].map((match) => match[1]!);

/** The version after `version`, when these changesets are released. */
export function nextVersion(version: string, changesets: string[]): string {
  const [major = 0, minor = 0, patch = 0] = toNumbers(version);
  const has = (bump: string): boolean =>
    changesets.some((changeset) =>
      new RegExp(`^["'].+["']: ${bump}$`, "m").test(changeset),
    );
  if (has("major")) return `${major + 1}.0.0`;
  if (has("minor")) return `${major}.${minor + 1}.0`;
  return has("patch") ? `${major}.${minor}.${patch + 1}` : version;
}

const CLAIM = new RegExp(
  [
    /(?<![\w.])\d|…/,
    /\b(?:two|three|four|five|six|seven|eight|nine|ten|dozens?|hundreds?|thousands?|half|twice|once|\w*seconds?|minutes?)\b/,
    /\bone (?!(?:of|is|was|for)\b)(?=\w)/,
    /\b(?:all|each|any\w*|every\w*|always|never|no|none|nobody|nothing|without|(?<!\bif you )only)\b/,
    /\b(?:faster|slower|fewer|less|(?<!\band )more|most|instead of|times)\b/,
  ]
    .map(({ source }) => source)
    .join("|"),
  "i",
);

const withoutMarkup = (text: string): string =>
  text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll("*", "")
    .replace(/[|\s]+/g, " ")
    .trim();

const blocksOf = (body: string): string[] =>
  body
    .replace(FENCE, (...[, , , , code]: string[]) =>
      [...code!.matchAll(/(?:^|\s)(?:#|\/\/) (.+)$/gm)]
        .map(([, comment]) => comment)
        .join("\n"),
    )
    .split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.) |\||#)/)
    .map(withoutMarkup);

export const textsInSource = (source: string): string =>
  [
    ...source
      .replace(/<(style|script)\b[\s\S]*?<\/\1>|\/\*[\s\S]*?\*\//g, "")
      .matchAll(/"([^"\n]*)"|`([^`]*)`|(?<!=)>([^<>{}]+)</g),
  ]
    .map(([, quoted, template, markup]) => quoted ?? template ?? markup!)
    .map((text) => text.replace(/\$\{[^}]*\}/g, "…"))
    .filter((text) => / /.test(text) && !/^(?:codemap |--)/.test(text))
    .join("\n\n");

const slugOf = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s/g, "-");

function proofProblems(
  proof: string,
  read: (path: string) => string | undefined,
): string[] {
  const links = [...proof.matchAll(/\]\(([^)#]+)(?:#([^)]+))?\)([^[]*)/g)];
  if (links.length === 0) return [`a row names no proof: ${proof}`];
  return links.flatMap(([, path, heading, after]) => {
    if (path!.startsWith("https://")) return [];
    const text = read(path!);
    if (text === undefined) return [`a proof is gone: ${path}`];
    const headings = [...text.matchAll(/^#+ (.+)$/gm)].map((match) =>
      slugOf(match[1]!),
    );
    return [
      ...(heading && !headings.includes(heading)
        ? [`a proof is gone: ${path}#${heading}`]
        : []),
      ...[...after!.matchAll(/"([^"]+)"/g)]
        .filter(([, quote]) => !text.includes(quote!))
        .map(([quote]) => `a proof is gone: ${quote} in ${path}`),
    ];
  });
}

export function claimProblems(
  texts: Map<string, string>,
  list: string,
  read: (path: string) => string | undefined,
): string[] {
  const proofs = [...list.matchAll(/^- (.+)$/gm)].map((match) => match[1]!);
  const proven = [...list.matchAll(/^ +- (.+)$/gm)]
    .map((match) => withoutMarkup(match[1]!))
    .toSorted((a, b) => b.length - a.length);
  const blocks = [...texts].flatMap(([place, body]) =>
    blocksOf(body).map((block) => ({ place, block })),
  );
  return [
    ...proofs.flatMap((proof) => proofProblems(proof, read)),
    ...proven
      .filter((text) => !blocks.some(({ block }) => block.includes(text)))
      .map((text) => `no text says this any more: "${text}"`),
    ...blocks.flatMap(({ place, block }) =>
      proven
        .reduce((rest, text) => rest.replaceAll(text, "\n"), block)
        .split(/\n|(?<=[.!?:]["')]*)\s+/)
        .filter(
          (sentence) =>
            /[a-z]{2}/.test(sentence) &&
            !sentence.endsWith("?") &&
            CLAIM.test(sentence.replace(/`[^`]*[a-z][^`]*`/gi, "code")),
        )
        .map(
          (sentence) =>
            `${place}: no proof for "${sentence.trim()}". Add a row with its proof to docs/claims.md`,
        ),
    ),
  ];
}
