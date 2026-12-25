import { describe, expect, it } from "bun:test";

import type { Program } from "oxc-parser";

import { oxcParser } from "../lazy-packages";
import { EverySyntax } from "../test-helpers/every-syntax";
import { extractCopyLines } from "./copy-lines";
import {
  hasMeaning,
  NODES_WITHOUT_MEANING,
  ONLY_AROUND_CODE,
  PROPERTIES_WITHOUT_MEANING,
} from "./without-meaning";

const syntax = new EverySyntax({
  isLeftOut: (kind) => (NODES_WITHOUT_MEANING as Set<string>).has(kind),
  isOnlyAroundCode: (kind) => (ONLY_AROUND_CODE as Set<string>).has(kind),
  hasMeaning,
});

function describeLines(program: Program): string {
  const lines = extractCopyLines(program, [0]);
  const { hashes, texts, parents, slots, names, values } = lines;
  return JSON.stringify(
    [hashes, texts, parents, slots, names, values].map((column) => [...column]),
  );
}

describe("every kind of node of the parser", () => {
  it("is compared or on the list of things without meaning", () => {
    const compared = new Set<string>();
    const missed: string[] = [];
    for (const { kind, property, programs, meanings } of syntax.changes()) {
      compared.add(kind);
      const different = new Set(programs.map(describeLines));
      if (different.size !== meanings) missed.push(`${kind}.${property}`);
    }
    expect(missed).toEqual([]);
    const kinds = [
      ...syntax.kinds(),
      ...Object.keys(oxcParser().visitorKeys as object),
    ];
    const isKnown = (kind: string): boolean =>
      compared.has(kind) || (NODES_WITHOUT_MEANING as Set<string>).has(kind);
    expect(kinds.filter((kind) => !isKnown(kind))).toEqual([]);
  });

  it("has nothing on the list that the parser doesn't have", () => {
    const kinds = syntax.kinds();
    const listed = [...NODES_WITHOUT_MEANING, ...ONLY_AROUND_CODE];
    expect(listed.filter((kind) => !kinds.has(kind))).toEqual([]);
    const all = new Set(
      [...kinds].flatMap((kind) => [...syntax.propertiesOf(kind)]),
    );
    const unknown = [...PROPERTIES_WITHOUT_MEANING].filter((entry) => {
      const [kind, property] = entry.split(".") as [string, string?];
      if (property === undefined) return !all.has(kind);
      return !syntax.propertiesOf(kind).has(property);
    });
    expect(unknown).toEqual(["end", "parent", "range", "start"]);
  });
});
