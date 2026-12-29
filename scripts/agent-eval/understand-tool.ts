#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const WEIGHTS = { name: 3, owner: 1.5, comment: 1, code: 1, folder: 0.5 };
const QUESTION_WEIGHT = 0.5;
const NEIGHBOUR_SHARE = 0.25;
const CALLERS_WEIGHT = 0.3;
const TYPICAL_LINES = 30;
const LISTED = 14;
const WITH_CODE = 6;
const PER_FILE = 4;
const CODE_LINES = 45;
const LONGEST_LINE = 160;
const NAMES_PER_LINE = 8;

const NOT_THE_PRODUCT =
  /(^|\/)(tests?|__tests__|__mocks__|examples?|playground|docs?|fixtures?|e2e|stories|benchmarks?|dist)\/|\.(test|spec|stories|d)\.[cm]?[jt]sx?$/;
const FILLERS = new Set(
  "a about after again all also an and any are as at be because been before but by can code did do does each else file find first for from function get gets go goes had has have how i if in into is it its just like made make makes me my no not of on once one only or other our out over same see set so some than that the their them then there these they thing this those to two up us use used user uses using value was way we what when where which while who why will with work works would you your".split(
    " ",
  ),
);

interface Definition {
  id: number;
  name: string;
  path: string;
  first: number;
  last: number;
  owner: string | null;
  comment: string | null;
  signature: string;
  callers: number;
}

interface Call {
  from: number;
  to: number;
  path: string;
  line: number;
}

type Field = keyof typeof WEIGHTS;
type Bags = Record<Field, Map<string, number>>;

interface Entry extends Definition {
  bags: Bags;
}

interface Ranked {
  entry: Entry;
  own: number;
  score: number;
  found: Map<Field, Set<string>>;
}

function stem(word: string): string {
  const plain = word.toLowerCase();
  if (plain.length < 5) return plain.replace(/(?<=\w{3})s$/, "");
  return plain
    .replace(/(ations?|ings?|ed|ers?|es|s)$/, "")
    .replace(/(.)\1$/, "$1")
    .replace(/e$/, "");
}

const wordsOf = (text: string): string[] =>
  (text.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? [])
    .filter((word) => word.length > 1)
    .map(stem);

function bagOf(text: string): Map<string, number> {
  const bag = new Map<string, number>();
  for (const word of wordsOf(text)) bag.set(word, (bag.get(word) ?? 0) + 1);
  return bag;
}

class Project {
  readonly entries: Entry[];
  readonly calls: Call[];
  readonly #byId: Map<number, Entry>;
  readonly #spread = new Map<string, number>();
  readonly #lines = new Map<string, string[]>();

  constructor(readonly root: string) {
    const db = new DatabaseSync(join(root, ".codemap", "index.db"), {
      readOnly: true,
    });
    const definitions = db
      .prepare(
        `SELECT s.id, s.name, s.file_path AS path, s.line_start AS first,
                s.line_end AS last, s.parent_name AS owner,
                s.doc_comment AS comment, s.signature,
                (SELECT COUNT(DISTINCT c.caller_symbol_id) FROM calls c
                  WHERE c.callee_symbol_id = s.id) AS callers
           FROM symbols s
          WHERE s.kind IN ('function', 'method', 'getter', 'setter')`,
      )
      .all() as unknown as Definition[];
    this.entries = definitions
      .filter(({ path }) => !NOT_THE_PRODUCT.test(path))
      .map((one) => ({ ...one, bags: this.#bags(one) }));
    this.#byId = new Map(this.entries.map((entry) => [entry.id, entry]));
    this.calls = (
      db
        .prepare(
          `SELECT caller_symbol_id AS "from", callee_symbol_id AS "to",
                  file_path AS path, line_start AS line
             FROM calls
            WHERE caller_symbol_id IS NOT NULL AND callee_symbol_id IS NOT NULL`,
        )
        .all() as unknown as Call[]
    ).filter(
      ({ from, to }) =>
        from !== to && this.#byId.has(from) && this.#byId.has(to),
    );
    db.close();
    for (const { bags } of this.entries) {
      const all = new Set(
        Object.values(bags).flatMap((bag) => [...bag.keys()]),
      );
      for (const word of all)
        this.#spread.set(word, (this.#spread.get(word) ?? 0) + 1);
    }
  }

  linesOf(path: string): string[] {
    let lines = this.#lines.get(path);
    if (lines === undefined) {
      const file = join(this.root, path);
      lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
      this.#lines.set(path, lines);
    }
    return lines;
  }

  #bags({ name, owner, comment, path, first, last }: Definition): Bags {
    const steps = path.split("/");
    const file = steps.pop() ?? "";
    return {
      name: bagOf(name),
      owner: bagOf(`${owner ?? ""} ${file.replace(/\.\w+$/, "")}`),
      comment: bagOf(comment ?? ""),
      code: bagOf(
        this.linesOf(path)
          .slice(first - 1, last)
          .join("\n"),
      ),
      folder: bagOf(steps.join(" ")),
    };
  }

  rarity(word: string): number {
    return Math.log(
      1 + this.entries.length / (1 + (this.#spread.get(word) ?? 0)),
    );
  }

  rank(question: string, guesses: string[]): Ranked[] {
    const wanted = new Map<string, number>();
    for (const word of question.match(/[A-Za-z]+/g) ?? [])
      if (!FILLERS.has(word.toLowerCase()))
        for (const part of wordsOf(word)) wanted.set(part, QUESTION_WEIGHT);
    for (const part of guesses.flatMap(wordsOf)) wanted.set(part, 1);

    const ranked = new Map<number, Ranked>();
    for (const entry of this.entries) {
      const found = new Map<Field, Set<string>>();
      let own = 0;
      const length = (entry.last - entry.first + 1) / TYPICAL_LINES;
      for (const [word, weight] of wanted) {
        for (const field of Object.keys(WEIGHTS) as Field[]) {
          const times = entry.bags[field].get(word);
          if (times === undefined) continue;
          const share =
            field === "code" ? (2 * times) / (times + 0.5 + 0.5 * length) : 1;
          own += weight * WEIGHTS[field] * share * this.rarity(word);
          found.set(field, (found.get(field) ?? new Set()).add(word));
        }
      }
      if (own > 0)
        ranked.set(entry.id, {
          entry,
          own: own + CALLERS_WEIGHT * Math.log(1 + entry.callers),
          score: 0,
          found,
        });
    }

    const nearby = new Map<number, Set<number>>();
    for (const { from, to } of this.calls) {
      nearby.set(from, (nearby.get(from) ?? new Set()).add(to));
      nearby.set(to, (nearby.get(to) ?? new Set()).add(from));
    }
    for (const one of ranked.values()) {
      const best = [...(nearby.get(one.entry.id) ?? [])]
        .map((id) => ranked.get(id)?.own ?? 0)
        .sort((a, b) => b - a)
        .slice(0, 2);
      one.score = one.own + NEIGHBOUR_SHARE * best.reduce((a, b) => a + b, 0);
    }

    const perFile = new Map<string, number>();
    return [...ranked.values()]
      .sort((a, b) => b.score - a.score || a.entry.id - b.entry.id)
      .filter(({ entry }) => {
        const count = (perFile.get(entry.path) ?? 0) + 1;
        perFile.set(entry.path, count);
        return count <= PER_FILE;
      })
      .slice(0, LISTED);
  }

  answer(question: string, guesses: string[]): string {
    const ranked = this.rank(question, guesses);
    if (ranked.length === 0)
      return "No function has any of these words. Try the words that the code may use.";
    const listed = new Set(ranked.map(({ entry }) => entry.id));
    const between = this.calls
      .filter(({ from, to }) => listed.has(from) && listed.has(to))
      .map(
        ({ from, to, path, line }) =>
          `${this.#title(from)} -> ${this.#title(to)}  ${path}:${line}`,
      );
    return [
      `${ranked.length} functions, best match first. Chosen by fixed rules: the words in name, file, comment and code, rare words count more, and calls to other matches. A match is no proof, and code in other words is missed: then ask again with other words.`,
      ...ranked.map((one, index) => this.#describe(one, index)),
      ...(between.length > 0
        ? [`Calls between them:\n${[...new Set(between)].join("\n")}`]
        : []),
    ].join("\n\n");
  }

  #title(id: number): string {
    const entry = this.#byId.get(id);
    if (entry === undefined) return "";
    return entry.owner === null ? entry.name : `${entry.owner}.${entry.name}`;
  }

  #names(ids: number[]): string {
    const names = [...new Set(ids.map((id) => this.#title(id)))];
    const more = names.length - NAMES_PER_LINE;
    return (
      names.slice(0, NAMES_PER_LINE).join(", ") +
      (more > 0 ? ` and ${more} more` : "")
    );
  }

  #describe({ entry, found }: Ranked, index: number): string {
    const { id, path, first, last, comment } = entry;
    const callers = this.calls.filter((c) => c.to === id).map((c) => c.from);
    const callees = this.calls.filter((c) => c.from === id).map((c) => c.to);
    const why = [...found]
      .map(([field, words]) => `${field}: ${[...words].join(" ")}`)
      .join("; ");
    return [
      `${index + 1}. ${this.#title(id)}  ${path}:${first}-${last}`,
      `   matches ${why}`,
      ...(callers.length > 0 ? [`   called by ${this.#names(callers)}`] : []),
      ...(callees.length > 0 ? [`   calls ${this.#names(callees)}`] : []),
      ...(index < WITH_CODE
        ? [this.#code(entry)]
        : comment === null
          ? []
          : [`   ${comment.split("\n")[0]?.slice(0, LONGEST_LINE)}`]),
    ].join("\n");
  }

  #code({ path, first, last }: Entry): string {
    const lines = this.linesOf(path).slice(first - 1, last);
    const shown = lines
      .slice(0, CODE_LINES)
      .map((line, at) => `${first + at}\t${line.slice(0, LONGEST_LINE)}`);
    if (lines.length > CODE_LINES)
      shown.push(`... ${lines.length - CODE_LINES} more lines`);
    return shown.join("\n");
  }
}

const [action, ...rest] = process.argv.slice(2);
if (action === "ask") {
  const [question = "", ...guesses] = rest;
  console.log(new Project(process.cwd()).answer(question, guesses));
} else {
  let project: Project | undefined;
  const server = new McpServer(
    { name: "codemap", version: "0.0.0" },
    {
      instructions:
        "To find out how something works or where it is decided in this project, call `understand` first, before Grep, Glob or Read. One call gives the code of the best matching functions with their callers. Then read only what is still open.",
    },
  );
  server.registerTool(
    "understand",
    {
      description:
        "Start here when you need to know how something works or where it is decided, before you search or read files. Ask in plain words. Gives the functions that fit best with their code, who calls them, what they call, and why each was picked. Add words that the code may use for it, because the question often uses others.",
      inputSchema: {
        question: z.string().describe("The question in plain words"),
        words: z
          .array(z.string())
          .describe(
            "5 to 15 words that names or comments in the code may have, for example for 'who wins when two people edit': conflict, merge, version, reconcile, stale",
          ),
      },
      annotations: { readOnlyHint: true },
      _meta: { "anthropic/alwaysLoad": true },
    },
    ({ question, words }) => {
      project ??= new Project(process.cwd());
      return {
        content: [{ type: "text", text: project.answer(question, words) }],
      };
    },
  );
  await server.connect(new StdioServerTransport());
}
