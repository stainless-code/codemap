import { readFileSync } from "node:fs";

type Path = readonly (string | number)[];

interface Item {
  key?: string;
  start: number;
  valueStart: number;
  end: number;
}

interface Container {
  start: number;
  items: Item[];
  close: number;
}

function fail(offset: number, what: string): never {
  throw new Error(`invalid JSON at offset ${offset}: ${what}`);
}

function endOf(pattern: string, text: string, start: number): number {
  const sticky = new RegExp(pattern, "y");
  sticky.lastIndex = start;
  return sticky.test(text) ? sticky.lastIndex : -1;
}

const BLOCK_COMMENT = String.raw`\/\*[^]*?\*\/`;
const COMMENT = String.raw`\/\/[^\r\n]*|${BLOCK_COMMENT}`;

function skipTrivia(text: string, start: number): number {
  return endOf(String.raw`(?:\s|${COMMENT})*`, text, start);
}

function scanString(text: string, start: number): number {
  const end = endOf(String.raw`"(?:[^"\\\n]|\\.)*"`, text, start);
  return end === -1 ? fail(start, "expected a string") : end;
}

function scanValue(text: string, start: number): number {
  const first = text[start];
  if (first === '"') return scanString(text, start);
  if (first === "{" || first === "[") {
    return scanContainer(text, start).close + 1;
  }
  const end = endOf(String.raw`[-+.\w]+`, text, start);
  return end === -1 ? fail(start, "expected a value") : end;
}

function scanContainer(text: string, start: number): Container {
  const isObject = text[start] === "{";
  const closer = isObject ? "}" : "]";
  const items: Item[] = [];
  let at = skipTrivia(text, start + 1);
  while (text[at] !== closer) {
    const item: Item = { start: at, valueStart: at, end: at };
    if (isObject) {
      const keyEnd = scanString(text, at);
      item.key = JSON.parse(text.slice(at, keyEnd)) as string;
      const colon = skipTrivia(text, keyEnd);
      if (text[colon] !== ":") fail(colon, "expected ':'");
      item.valueStart = skipTrivia(text, colon + 1);
    }
    item.end = scanValue(text, item.valueStart);
    items.push(item);
    at = skipTrivia(text, item.end);
    if (text[at] === ",") at = skipTrivia(text, at + 1);
    else if (text[at] !== closer) fail(at, `expected ',' or '${closer}'`);
  }
  return { start, items, close: at };
}

function valueAt(text: string, start: number): unknown {
  if (text[start] === "{") {
    return Object.fromEntries(
      scanContainer(text, start).items.map((item) => [
        item.key,
        valueAt(text, item.valueStart),
      ]),
    );
  }
  if (text[start] === "[") {
    return scanContainer(text, start).items.map((item) =>
      valueAt(text, item.valueStart),
    );
  }
  return JSON.parse(text.slice(start, scanValue(text, start)));
}

export function parseJsonc(text: string): unknown {
  const start = skipTrivia(text, 0);
  const value = valueAt(text, start);
  const rest = skipTrivia(text, scanValue(text, start));
  return rest === text.length ? value : fail(rest, "expected the end");
}

export function readUtf8Strict(path: string): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    readFileSync(path),
  );
}

function itemAt(container: Container, key: string | number): number {
  return typeof key === "number"
    ? key
    : container.items.findLastIndex((item) => item.key === key);
}

function locate(
  text: string,
  path: Path,
): { container: Container; rest: Path } {
  let start = skipTrivia(text, 0);
  for (let depth = 0; ; depth++) {
    const opener = typeof path[depth] === "number" ? "[" : "{";
    if (text[start] !== opener) {
      fail(start, `expected ${opener === "{" ? "an object" : "a list"}`);
    }
    const container = scanContainer(text, start);
    const item = container.items[itemAt(container, path[depth]!)];
    if (item === undefined || depth === path.length - 1) {
      return { container, rest: path.slice(depth) };
    }
    start = item.valueStart;
  }
}

function indentUnit(text: string): string {
  return /\n([ \t]+)["[{]/.exec(text)?.[1] ?? "  ";
}

function newLineLike(text: string, at: number): string {
  const line = text.lastIndexOf("\n", at - 1) + 1;
  const indent = text.slice(line, endOf(String.raw`[ \t]*`, text, line));
  return (text.includes("\r\n") ? "\r\n" : "\n") + indent;
}

function spaceBefore(text: string, at: number): string {
  return text.slice(text.slice(0, at).trimEnd().length, at);
}

function render(text: string, value: unknown, lead: string): string {
  return lead.includes("\n")
    ? JSON.stringify(value, null, indentUnit(text)).replaceAll("\n", lead)
    : JSON.stringify(value);
}

function insert(
  text: string,
  { start, items, close }: Container,
  label: string,
  value: unknown,
): string {
  const last = items.at(-1);
  if (last === undefined) {
    const isBare = close === start + 1;
    const after = isBare ? newLineLike(text, start) : "";
    const lead = isBare ? after + indentUnit(text) : "";
    const added = lead + label + render(text, value, lead) + after;
    return text.slice(0, start + 1) + added + text.slice(start + 1);
  }
  const space = spaceBefore(text, last.start);
  const lead = space.includes("\n") ? space : " ";
  const added = lead + label + render(text, value, lead);
  const comment = lead === " " ? BLOCK_COMMENT : COMMENT;
  const sameLineComments = String.raw`(?:[ \t]*(?:${comment}))*`;
  const comma = skipTrivia(text, last.end);
  if (text[comma] === ",") {
    const at = endOf(sameLineComments, text, comma + 1);
    return `${text.slice(0, at)}${added},${text.slice(at)}`;
  }
  const at = endOf(sameLineComments, text, last.end);
  return `${text.slice(0, last.end)},${text.slice(last.end, at)}${added}${text.slice(at)}`;
}

export function setMember(
  text: string,
  path: readonly string[],
  value: unknown,
): string {
  const { container, rest } = locate(text, path);
  const key = rest[0] as string;
  const item = container.items[itemAt(container, key)];
  if (item !== undefined) {
    const isOwnLine = spaceBefore(text, item.start).includes("\n");
    const lead = isOwnLine ? newLineLike(text, item.start) : "";
    return (
      text.slice(0, item.valueStart) +
      render(text, value, lead) +
      text.slice(item.end)
    );
  }
  const nested = rest
    .slice(1)
    .reduceRight<unknown>((inner, name) => ({ [name]: inner }), value);
  return insert(text, container, `${JSON.stringify(key)}: `, nested);
}

export function addItem(
  text: string,
  path: readonly string[],
  value: unknown,
): string {
  const { container, rest } = locate(text, [...path, -1]);
  if (rest.length > 1) fail(container.start, `no list "${path.join(".")}"`);
  return insert(text, container, "", value);
}

export function removeItem(text: string, path: Path): string {
  const { container, rest } = locate(text, path);
  const index = itemAt(container, rest[0]!);
  const item = container.items[index];
  if (item === undefined || rest.length > 1) return text;
  const space = spaceBefore(text, item.start);
  const start = item.start - space.length;
  const after = skipTrivia(text, item.end);
  if (text[after] === ",") return text.slice(0, start) + text.slice(after + 1);
  const previous = container.items[index - 1];
  if (previous !== undefined) {
    const comma = skipTrivia(text, previous.end);
    return (
      text.slice(0, comma) + text.slice(comma + 1, start) + text.slice(item.end)
    );
  }
  const isAlone = space !== "" && after === container.close;
  return text.slice(0, start) + text.slice(isAlone ? after : item.end);
}
