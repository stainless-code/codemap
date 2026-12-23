/**
 * SQL tokens in lexical order, without comments. Line comments end only at LF
 * (as in SQLite); `$name(...)` style parameter tokens may contain `;`.
 */
export function sqlTokens(sql: string): string[] {
  const tokens =
    sql.match(
      /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[$:@][\w]+(?:::[\w]+)*(?:\([^)]*\))?|\w+|;|[^\s]/g,
    ) ?? [];
  return tokens.filter(
    (token) => !token.startsWith("--") && !token.startsWith("/*"),
  );
}

export interface SqlSource {
  /** Lower case, without quotes and schema. */
  table: string;
  /** An outer join keeps rows without this table. */
  isOptional: boolean;
}

/** What stands between two parentheses, or outside of all. */
interface Level {
  sources: SqlSource[];
  /** Where the sources of the current FROM clause start. */
  clauseStart: number;
  isInFrom: boolean;
  expectsSource: boolean;
  isNextOptional: boolean;
  /** Belongs to a source that is optional itself. */
  isOptional: boolean;
}

const JOIN_WORDS = new Set([
  "NATURAL",
  "LEFT",
  "RIGHT",
  "FULL",
  "INNER",
  "OUTER",
  "CROSS",
]);
const FROM_ENDS = new Set([
  "SELECT",
  "WITH",
  "VALUES",
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "ORDER",
  "LIMIT",
  "UNION",
  "EXCEPT",
  "INTERSECT",
]);

/** The tables after FROM and JOIN. Names of `WITH name AS (…)` are no tables. */
export function sqlSources(sql: string): SqlSource[] {
  const tokens = sqlTokens(sql);
  const words = tokens.map((token) => token.toUpperCase());
  const ctes = cteNames(tokens, words);
  const levels: Level[] = [];
  let level = createLevel();

  for (let i = 0; i < tokens.length; i++) {
    const word = words[i]!;
    if (word === "(") {
      levels.push(level);
      const inner = createLevel();
      inner.isInFrom = inner.expectsSource = level.expectsSource;
      inner.isOptional =
        level.isOptional || (level.expectsSource && level.isNextOptional);
      level.expectsSource = false;
      level = inner;
    } else if (word === ")") {
      const outer = levels.pop();
      if (outer === undefined) continue;
      outer.sources.push(...level.sources);
      level = outer;
    } else if (word === "FROM" && words[i - 1] !== "DISTINCT") {
      level.clauseStart = level.sources.length;
      level.isInFrom = level.expectsSource = true;
      level.isNextOptional = false;
    } else if (word === "JOIN") {
      const kinds = joinWords(words, i);
      if (kinds.has("RIGHT") || kinds.has("FULL")) {
        for (const source of level.sources.slice(level.clauseStart)) {
          source.isOptional = true;
        }
      }
      level.expectsSource = true;
      level.isNextOptional = kinds.has("LEFT") || kinds.has("FULL");
    } else if (word === "," && level.isInFrom) {
      level.expectsSource = true;
      level.isNextOptional = false;
    } else if (FROM_ENDS.has(word)) {
      level.isInFrom = level.expectsSource = false;
    } else if (level.expectsSource) {
      level.expectsSource = false;
      const isQualified = tokens[i + 1] === ".";
      if (isQualified) i += 2;
      const table = plainName(tokens[i] ?? "");
      if (isQualified || !ctes.has(table)) {
        level.sources.push({
          table,
          isOptional: level.isOptional || level.isNextOptional,
        });
      }
    }
  }
  return [...levels, level].flatMap(({ sources }) => sources);
}

function createLevel(): Level {
  return {
    sources: [],
    clauseStart: 0,
    isInFrom: false,
    expectsSource: false,
    isNextOptional: false,
    isOptional: false,
  };
}

function joinWords(words: readonly string[], join: number): Set<string> {
  const kinds = new Set<string>();
  for (let i = join - 1; JOIN_WORDS.has(words[i] ?? ""); i--) {
    kinds.add(words[i]!);
  }
  return kinds;
}

/** `name AS (`, `name(a, b) AS (`, `name AS NOT MATERIALIZED (`. */
function cteNames(
  tokens: readonly string[],
  words: readonly string[],
): Set<string> {
  const names = new Set<string>();
  for (let i = 1; i < words.length; i++) {
    if (words[i] !== "AS") continue;
    let body = i + 1;
    if (words[body] === "NOT") body++;
    if (words[body] === "MATERIALIZED") body++;
    if (words[body] !== "(") continue;
    let name = i - 1;
    if (words[name] === ")") name = words.lastIndexOf("(", name) - 1;
    if (name >= 0) names.add(plainName(tokens[name]!));
  }
  return names;
}

function plainName(token: string): string {
  const inner = /^(["'`]|\[)([\s\S]*)(?:\1|\])$/.exec(token);
  return (inner?.[2] ?? token).toLowerCase();
}
