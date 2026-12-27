import { posix } from "node:path";

const SCRIPT_NAME = /^(?:Dockerfile.*|Makefile|.*\.sh)$/i;
const YAML_WITH_SCRIPTS =
  /^\.github\/.*\.ya?ml$|(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/;
const SCRIPT_KEY = /^( *(?:- +)?)(?:run|command|entrypoint):(.*)$/;

const RUNS_THE_NEXT_WORD =
  "!|RUN|CMD|ENTRYPOINT|npx|bunx|pnpx|npm|pnpm|yarn|bun|node|deno|exec|x|dlx|sudo|time|env|cross-env|cross-env-shell|dotenv|nodemon|xargs|nohup|nice|watch|command|eval|timeout[ \\t]+\\S+|then|do|else|if|while|until";
const OPTION = "-\\S+";
const VARIABLE = `\\w+=(?:"[^"]*"|'[^']*'|[^\\s;&|(\`]*)`;
const QUOTED_COMMAND = `(?<=[\\s(\\[,])(?<!\\b(?:echo|printf)\\s(?:-\\S+\\s)?)["']`;
const COMMAND = new RegExp(
  `(?:^|[\\n;&|(\`]|${QUOTED_COMMAND}|\\s--(?=\\s)|\\bexec(?=\\s))[ \\t@\\[]*` +
    `((?:(?:${RUNS_THE_NEXT_WORD}|${OPTION}|${VARIABLE})[ \\t]+)*[^\\s;&|()"'\`]+)`,
  "g",
);
const COMMENT = /(?<=^|[ \t])#.*/gm;
const LINE_CONTINUATION = /\\\r?\n/g;

export function isScript(path: string): boolean {
  return (
    SCRIPT_NAME.test(posix.basename(path)) || /(?:^|\/)\.husky\//.test(path)
  );
}

export function isYamlWithScripts(path: string): boolean {
  return YAML_WITH_SCRIPTS.test(path);
}

export function commandPlacesIn(script: string): Set<number> {
  const text = blank(blank(script, COMMENT), LINE_CONTINUATION);
  const places = new Set<number>();
  for (const { 0: match, 1: words = "", index } of text.matchAll(COMMAND)) {
    const start = index + match.length - words.length;
    for (const { 0: word, index: offset } of words.matchAll(/\S+/g)) {
      if (!/^-|=/.test(word)) places.add(start + offset);
    }
  }
  return places;
}

export function commandPlacesInYaml(text: string): Set<number> {
  const places = new Set<number>();
  const lines = text.split("\n");
  let start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const [, before = "", value] = SCRIPT_KEY.exec(line) ?? [];
    let script = value ?? "";
    const scriptStart = start + line.length - script.length;
    start += line.length + 1;
    if (value === undefined) continue;
    if (/^\s*[|>]/.test(script)) script = " ".repeat(script.length);
    while (i + 1 < lines.length && isDeeper(lines[i + 1]!, before.length)) {
      i++;
      script += `\n${lines[i]}`;
      start += lines[i]!.length + 1;
    }
    for (const place of commandPlacesIn(script)) {
      places.add(scriptStart + place);
    }
  }
  return places;
}

function isDeeper(line: string, column: number): boolean {
  return line.trim() === "" || line.search(/\S/) > column;
}

export function withoutComments(text: string): string {
  return blank(text, COMMENT);
}

function blank(text: string, pattern: RegExp): string {
  return text.replace(pattern, ({ length }) => " ".repeat(length));
}
