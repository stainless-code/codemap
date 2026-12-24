import { describe, expect, it } from "bun:test";

import { linesOfFiles } from "../test-helpers/copies";
import { countPlaces } from "./count-places";
import { findCopies, indexCopyLines } from "./find-copies";

const functionNamed = (name: string, field: string): string => `
export function ${name}(orders, rate) {
  const open = orders.filter((order) => !order.${field} && order.price > rate.min);
  for (const order of open) {
    order.${field} = order.price * order.amount * rate.share;
    log.info("order", order.id, order.${field}, rate.name);
    store.write(order.id, order.${field}, rate.id, rate.name);
  }
  notify(open.length, rate.id, rate.name, rate.share);
  return open.map((order) => order.${field} ?? rate.min);
}
`;
const TAX = functionNamed("addTax", "tax");
const DISCOUNT = functionNamed("addDiscount", "discount");
const UNRELATED = `
export class Queue {
  #jobs = [];
  push(job) { this.#jobs.push({ job, at: clock.now() }); }
  drain() {
    while (this.#jobs.length > 0) {
      const { job, at } = this.#jobs.shift();
      try { job.run(at); } catch (error) { this.onError?.(error, job); }
    }
  }
}
`;

function placesBeforeAndAfter(
  before: Record<string, string>,
  after: Record<string, string>,
): [before: number, after: number][] {
  const lines = linesOfFiles(after);
  const [then, now] = [
    indexCopyLines(linesOfFiles(before)),
    indexCopyLines(lines),
  ];
  return findCopies(lines).flatMap(({ fileA, a, fileB, b }) =>
    (
      [
        [fileA, a],
        [fileB, b],
      ] as const
    ).map(([file, side]): [number, number] => [
      countPlaces(lines.get(file)!, side, then),
      countPlaces(lines.get(file)!, side, now),
    ]),
  );
}

describe("countPlaces", () => {
  const base = { "a.ts": TAX, "b.ts": TAX + DISCOUNT };

  it("counts one place more for a new copy", () => {
    expect(placesBeforeAndAfter({ "a.ts": TAX }, base)).toEqual([
      [1, 2],
      [1, 2],
    ]);
  });

  it.each([
    ["a renamed file", { "z.ts": TAX, "b.ts": TAX + DISCOUNT }],
    [
      "a function in another file",
      { "a.ts": TAX, "b.ts": DISCOUNT, "c.ts": TAX },
    ],
    ["functions in another order", { "a.ts": TAX, "b.ts": DISCOUNT + TAX }],
    [
      "another format",
      {
        "a.ts": TAX.replaceAll(/, | => /g, (text) => `${text}\n`),
        "b.ts": TAX + DISCOUNT,
      },
    ],
    [
      "renamed variables",
      { "a.ts": TAX.replaceAll(/\border\b/g, "entry"), "b.ts": TAX + DISCOUNT },
    ],
  ])("counts as many places as before for %s", (_, after) => {
    expect(placesBeforeAndAfter(base, after)).toEqual([
      [2, 2],
      [2, 2],
    ]);
  });

  it("counts no place where only half of the code is", () => {
    const twice = TAX + TAX.replace("addTax", "addTaxAgain");
    expect(
      placesBeforeAndAfter({ "a.ts": TAX }, { "a.ts": twice, "b.ts": twice }),
    ).toContainEqual([0, 2]);
  });

  it("counts code as one place when other code left its middle", () => {
    expect(
      placesBeforeAndAfter(
        {
          "a.ts": TAX + UNRELATED + DISCOUNT,
          "b.ts": TAX + UNRELATED + DISCOUNT,
        },
        { "a.ts": TAX + DISCOUNT, "b.ts": TAX + DISCOUNT },
      ),
    ).toEqual([
      [2, 2],
      [2, 2],
    ]);
  });
});
