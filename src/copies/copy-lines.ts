import { Hasher } from "./hasher";

export interface CopyLines {
  hashes: Float64Array;
  tokens: Uint32Array;
  logic: Uint32Array;
  parents: Int32Array;
  lastInside: Uint32Array;
  startLines: Uint32Array;
  endLines: Uint32Array;
  nameOffsets: Uint32Array;
  declaredCounts: Uint32Array;
  names: Uint32Array;
  valueOffsets: Uint32Array;
  values: Uint32Array;
}

interface Part {
  role: "fixed" | "declared" | "used";
  text: string;
}

interface Draft {
  start: number;
  end: number;
  tokens: number;
  logic: number;
  parts: Part[];
  values: number[];
  inside: Draft[];
}

interface Line extends Draft {
  hash: number;
  declared: number[];
  used: number[];
  parent: number;
  lastInside: number;
}

const LARGE_FROM = 8;

const hashOf = (text: string): number => new Hasher().text(text).bits32();

function hashWithNamePattern(
  parts: readonly Part[],
  localNames: ReadonlySet<string>,
) {
  const hasher = new Hasher();
  const slots = new Map<string, number>();
  const declared: number[] = [];
  const used: number[] = [];
  for (const { role, text } of parts) {
    if (role === "fixed") hasher.text(text);
    else if (!localNames.has(text)) hasher.text(`outside ${text}`);
    else {
      if (role === "declared") declared.push(hashOf(text));
      else if (!slots.has(text)) used.push(hashOf(text));
      if (role === "declared" || !slots.has(text)) slots.set(text, slots.size);
      hasher.text(`${role} ${slots.get(text)}`);
    }
  }
  return { hash: hasher.bits53(), declared, used };
}

function offsetsOf(lists: readonly (readonly number[])[]): Uint32Array {
  const offsets = new Uint32Array(lists.length + 1);
  lists.forEach((list, at) => {
    offsets[at + 1] = offsets[at]! + list.length;
  });
  return offsets;
}

export class CopyLineWriter {
  readonly #lines: Line[] = [];
  readonly #open: Draft[] = [];
  readonly #lineAt: (offset: number) => number;
  #localNames = new Set<string>();

  constructor(lineAt: (offset: number) => number) {
    this.#lineAt = lineAt;
  }

  scopeOfNames(start: number, end: number, write: () => void): void {
    const scope = this.#write(start, end, write);
    for (const draft of scope.inside) this.#finishLine(draft, -1);
    this.#localNames = new Set();
  }

  line(start: number, end: number, write: () => void): void {
    const draft = this.#write(start, end, write);
    this.#current().inside.push(draft);
  }

  ownLineIfLarge(start: number, end: number, write: () => void): void {
    const line = this.#current();
    const { tokens, logic } = line;
    const [parts, values, inside] = [
      line.parts.length,
      line.values.length,
      line.inside.length,
    ];
    write();
    if (line.tokens - tokens < LARGE_FROM) return;
    const own: Draft = {
      start,
      end,
      tokens: line.tokens - tokens,
      logic: line.logic - logic,
      parts: line.parts.splice(parts),
      values: line.values.splice(values),
      inside: line.inside.splice(inside),
    };
    line.tokens = tokens;
    line.logic = logic;
    line.parts.push({ role: "fixed", text: "…" });
    line.inside.push(own);
  }

  token(text: string): void {
    this.#add("fixed", text).tokens++;
  }

  logic(text: string): void {
    const line = this.#add("fixed", text);
    line.tokens++;
    line.logic++;
  }

  shape(size: number): void {
    this.#add("fixed", `/${size}`);
  }

  value(kind: string, text: string): void {
    const line = this.#add("fixed", kind);
    line.tokens++;
    line.values.push(hashOf(text));
  }

  name(name: string, role: "declared" | "used"): void {
    if (role === "declared") this.#localNames.add(name);
    this.#add(role, name).tokens++;
  }

  finish(): CopyLines {
    const lines = this.#lines;
    const names = lines.map(({ declared, used }) => declared.concat(used));
    const values = lines.map((line) => line.values);
    const column = (read: (line: Line) => number) =>
      Uint32Array.from(lines, read);
    return {
      hashes: Float64Array.from(lines, ({ hash }) => hash),
      tokens: column(({ tokens }) => tokens),
      logic: column(({ logic }) => logic),
      parents: Int32Array.from(lines, ({ parent }) => parent),
      lastInside: column(({ lastInside }) => lastInside),
      startLines: column(({ start }) => this.#lineAt(start)),
      endLines: column(({ end }) => this.#lineAt(end)),
      nameOffsets: offsetsOf(names),
      declaredCounts: column(({ declared }) => declared.length),
      names: Uint32Array.from(names.flat()),
      valueOffsets: offsetsOf(values),
      values: Uint32Array.from(values.flat()),
    };
  }

  #write(start: number, end: number, write: () => void): Draft {
    const draft: Draft = {
      start,
      end,
      tokens: 0,
      logic: 0,
      parts: [],
      values: [],
      inside: [],
    };
    this.#open.push(draft);
    write();
    this.#open.pop();
    return draft;
  }

  #current(): Draft {
    const draft = this.#open.at(-1);
    if (draft === undefined) throw new Error("Nothing is open to write into.");
    return draft;
  }

  #add(role: Part["role"], text: string): Draft {
    const draft = this.#current();
    draft.parts.push({ role, text });
    return draft;
  }

  #finishLine(draft: Draft, parent: number): void {
    const index = this.#lines.length;
    const line: Line = {
      ...draft,
      ...hashWithNamePattern(draft.parts, this.#localNames),
      parts: [],
      inside: [],
      parent,
      lastInside: index,
    };
    this.#lines.push(line);
    for (const inner of draft.inside) this.#finishLine(inner, index);
    line.lastInside = this.#lines.length - 1;
  }
}

export function sumTokens(lines: CopyLines, from: number, to: number): number {
  let tokens = 0;
  for (let at = from; at < to; at++) tokens += lines.tokens[at]!;
  return tokens;
}

export function sliceLines(
  lines: CopyLines,
  from: number,
  to: number,
): CopyLines {
  const [firstName, lastName] = [
    lines.nameOffsets[from]!,
    lines.nameOffsets[to]!,
  ];
  const [firstValue, lastValue] = [
    lines.valueOffsets[from]!,
    lines.valueOffsets[to]!,
  ];
  return {
    hashes: lines.hashes.slice(from, to),
    tokens: lines.tokens.slice(from, to),
    logic: lines.logic.slice(from, to),
    parents: lines.parents
      .slice(from, to)
      .map((parent) => (parent < from ? -1 : parent - from)),
    lastInside: lines.lastInside
      .slice(from, to)
      .map((last) => Math.min(last, to - 1) - from),
    startLines: lines.startLines.slice(from, to),
    endLines: lines.endLines.slice(from, to),
    nameOffsets: lines.nameOffsets
      .slice(from, to + 1)
      .map((offset) => offset - firstName),
    declaredCounts: lines.declaredCounts.slice(from, to),
    names: lines.names.slice(firstName, lastName),
    valueOffsets: lines.valueOffsets
      .slice(from, to + 1)
      .map((offset) => offset - firstValue),
    values: lines.values.slice(firstValue, lastValue),
  };
}
