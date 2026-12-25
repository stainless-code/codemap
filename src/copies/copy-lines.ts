import { Hasher } from "./hasher";

export interface CopyLines {
  hashes: Float64Array;
  texts: Uint32Array;
  tokens: Uint32Array;
  logic: Uint32Array;
  parents: Int32Array;
  slots: Uint32Array;
  lastInside: Uint32Array;
  startLines: Uint32Array;
  endLines: Uint32Array;
  nameOffsets: Uint32Array;
  declaredCounts: Uint32Array;
  names: Uint32Array;
  valueOffsets: Uint32Array;
  values: Uint32Array;
}

export interface Origin {
  starts: number[];
  ends: number[];
  sourceLines: number[][];
  texts: Map<number, string>;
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
  slots: number;
  slot: number;
  block: number;
  partsInBlock: number;
  list: List | undefined;
  sourceLines: number[];
  inside: Draft[];
}

interface List {
  slot: number;
  partsAfterLine: number;
}

interface Line extends Draft {
  hash: number;
  text: number;
  declared: number[];
  used: number[];
  parent: number;
  lastInside: number;
}

const LARGE_FROM = 8;
const SLOT_STEP = 2;
const IN_LIST = 1;
const BLOCK: Part = { role: "fixed", text: "{…}" };
const OWN_LINE: Part = { role: "fixed", text: "…" };

const FIXED = 0;
const NAME = 1;
const OUTSIDE = 2;
const DECLARED = 3;
const USED = 4;

const hashOf = (text: string): number => new Hasher().text(text).bits32();

class Words {
  readonly #hashes = new Map<string, number>();

  hash(word: string): number {
    let hash = this.#hashes.get(word);
    if (hash === undefined) {
      hash = new Hasher().text(word).bits53();
      this.#hashes.set(word, hash);
    }
    return hash;
  }
}

function hashWithNamePattern(
  { parts, values }: Draft,
  localNames: ReadonlySet<string>,
  words: Words,
) {
  const hasher = new Hasher();
  const text = new Hasher();
  const slots = new Map<string, number>();
  let nextSlot = 0;
  const declared: number[] = [];
  const used: number[] = [];
  for (const { role, text: word } of parts) {
    const hash = words.hash(word);
    if (role === "fixed") {
      text.kind(FIXED).number(hash);
      hasher.kind(FIXED).number(hash);
      continue;
    }
    text.kind(NAME).number(hash);
    if (!localNames.has(word)) hasher.kind(OUTSIDE).number(hash);
    else {
      if (role === "declared") declared.push(hashOf(word));
      else if (!slots.has(word)) used.push(hashOf(word));
      if (role === "declared" || !slots.has(word)) slots.set(word, nextSlot++);
      hasher.kind(role === "declared" ? DECLARED : USED);
      hasher.number(slots.get(word)!);
    }
  }
  for (const value of values) text.number(value);
  return { hash: hasher.bits53(), text: text.bits32(), declared, used };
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
  readonly #origin: Origin | undefined;
  readonly #words = new Words();
  #localNames = new Set<string>();

  constructor(lineAt: (offset: number) => number, origin?: Origin) {
    this.#lineAt = lineAt;
    this.#origin = origin;
  }

  scopeOfNames(start: number, end: number, write: () => void): void {
    const scope = this.#write(start, end, () => this.block(write));
    for (const draft of scope.inside) this.#finishLine(draft, -1);
    this.#localNames = new Set();
  }

  line(start: number, end: number, write: () => void): void {
    const draft = this.#write(start, end, write);
    const line = this.#current();
    draft.slot = this.#slotForNextLine(line);
    line.inside.push(draft);
  }

  branch(start: number, end: number, write: () => void): void {
    const draft = this.#write(start, end, write);
    const line = this.#current();
    draft.slot = SLOT_STEP * ++line.slots;
    line.inside.push(draft);
  }

  block(write: () => void): void {
    const line = this.#current();
    this.#within(line, this.#newSlot(line), write);
  }

  list(write: () => void): void {
    this.#withList(this.#current(), { slot: 0, partsAfterLine: -1 }, write);
  }

  ownLineIfLarge(start: number, end: number, write: () => void): void {
    const line = this.#current();
    const { tokens, logic, slots } = line;
    const [parts, values, inside, sourceLines] = [
      line.parts.length,
      line.values.length,
      line.inside.length,
      line.sourceLines.length,
    ];
    this.#addSourceLines(line, start, end);
    this.#withList(line, undefined, () => this.#within(line, 0, write));
    if (line.tokens - tokens < LARGE_FROM) return;
    const own: Draft = {
      start,
      end,
      tokens: line.tokens - tokens,
      logic: line.logic - logic,
      parts: line.parts.splice(parts),
      values: line.values.splice(values),
      slots: line.slots - slots,
      slot: 0,
      block: 0,
      partsInBlock: 0,
      list: undefined,
      sourceLines: line.sourceLines.splice(sourceLines),
      inside: line.inside.splice(inside),
    };
    for (const inner of own.inside) inner.slot -= SLOT_STEP * slots;
    line.tokens = tokens;
    line.logic = logic;
    line.slots = slots;
    own.slot = this.#newSlot(line, OWN_LINE);
    line.inside.push(own);
  }

  placeAt(start: number, end: number): void {
    this.#addSourceLines(this.#current(), start, end);
  }

  token(text: string): void {
    this.#add("fixed", text).tokens++;
  }

  logic(text: string): void {
    const line = this.#add("fixed", text);
    line.tokens++;
    line.logic++;
  }

  shape(text: string): void {
    this.#add("fixed", `/${text}`);
  }

  value(kind: string, text: string): void {
    const line = this.#add("fixed", kind);
    const value = hashOf(text);
    line.tokens++;
    line.values.push(value);
    this.#origin?.texts.set(value, text);
  }

  name(name: string, role: "declared" | "used"): void {
    if (role === "declared") this.#localNames.add(name);
    this.#origin?.texts.set(hashOf(name), name);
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
      texts: column(({ text }) => text),
      tokens: column(({ tokens }) => tokens),
      logic: column(({ logic }) => logic),
      parents: Int32Array.from(lines, ({ parent }) => parent),
      slots: column(({ slot }) => slot),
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
      slots: 0,
      slot: 0,
      block: 0,
      partsInBlock: 0,
      list: undefined,
      sourceLines: [],
      inside: [],
    };
    this.#addSourceLines(draft, start, end);
    this.#open.push(draft);
    write();
    this.#open.pop();
    return draft;
  }

  #newSlot(line: Draft, mark: Part = BLOCK): number {
    const { list } = line;
    const isNextInList = list?.partsAfterLine === line.parts.length;
    const slot = isNextInList
      ? list.slot
      : SLOT_STEP * ++line.slots + (list ? IN_LIST : 0);
    line.parts.push(mark);
    if (mark === BLOCK) line.partsInBlock = line.parts.length;
    if (list) line.list = { slot, partsAfterLine: line.parts.length };
    return slot;
  }

  #slotForNextLine(line: Draft): number {
    if (line.block === 0) return this.#newSlot(line);
    const isAfterOwnCode = line.parts.length > line.partsInBlock;
    if (isAfterOwnCode) line.block = this.#newSlot(line);
    return line.block;
  }

  #withList(line: Draft, list: List | undefined, write: () => void): void {
    const outerList = line.list;
    line.list = list;
    write();
    line.list = outerList;
  }

  #within(line: Draft, block: number, write: () => void): void {
    const { block: outerBlock, partsInBlock } = line;
    line.block = block;
    write();
    line.block = outerBlock;
    line.partsInBlock = partsInBlock;
  }

  #addSourceLines(draft: Draft, start: number, end: number): void {
    if (this.#origin === undefined) return;
    draft.sourceLines.push(this.#lineAt(start), this.#lineAt(end));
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
    const [part, ...otherParts] = draft.parts;
    if (part === OWN_LINE && otherParts.length === 0) {
      const { start, end, slot } = draft;
      const inner = draft.inside[0]!;
      const sourceLines = [...draft.sourceLines, ...inner.sourceLines];
      this.#finishLine({ ...inner, start, end, slot, sourceLines }, parent);
      return;
    }
    const index = this.#lines.length;
    this.#origin?.starts.push(draft.start);
    this.#origin?.ends.push(draft.end + 1);
    this.#origin?.sourceLines.push(draft.sourceLines);
    const line: Line = {
      ...draft,
      ...hashWithNamePattern(draft, this.#localNames, this.#words),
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

export const isInList = (slot: number): boolean => slot % SLOT_STEP === IN_LIST;

const tokensBefore = new WeakMap<CopyLines, Uint32Array>();

function countTokensBefore(lines: CopyLines): Uint32Array {
  const before = new Uint32Array(lines.tokens.length + 1);
  for (let at = 0; at < lines.tokens.length; at++) {
    before[at + 1] = before[at]! + lines.tokens[at]!;
  }
  tokensBefore.set(lines, before);
  return before;
}

export function sumTokens(lines: CopyLines, from: number, to: number): number {
  const before = tokensBefore.get(lines) ?? countTokensBefore(lines);
  return to > from ? before[to]! - before[from]! : 0;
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
    texts: lines.texts.slice(from, to),
    tokens: lines.tokens.slice(from, to),
    logic: lines.logic.slice(from, to),
    parents: lines.parents
      .slice(from, to)
      .map((parent) => (parent < from ? -1 : parent - from)),
    slots: lines.slots.slice(from, to),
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
