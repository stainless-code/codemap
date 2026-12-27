import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ImpactResult } from "../application/impact-engine";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const indexTs = join(import.meta.dir, "..", "index.ts");

const numbered = (count: number, line: (n: number) => string): string =>
  Array.from({ length: count }, (_, n) => line(n)).join("\n");

const FILES: Record<string, string> = {
  "orders.ts": `
export class OrderService {
  remove() {}
  clear(): void;
  clear(all: boolean): void;
  clear() { this.remove(); }
}
export function openOrders() {}`,
  "shop.ts": `
export * from "./orders";`,
  "audit.ts": `
import { openOrders } from "./orders";
export function audit() { openOrders().clear(); }`,
  "controller.ts": `
import { OrderService } from "./orders";
export class OrdersController {
  constructor(private readonly orders: OrderService) {}
  clearAll(cache) { this.orders.clear(); cache.clear(); }
}`,
  "account.ts": `
import { OrderService } from "./shop";
export function closeAccount(cache) {
  const { orderService } = services(OrderService);
  cache.clear();
  orderService.clear();
}`,
  "lazy.ts": `
export async function nightly() {
  const orders = create(await import("./orders"));
  orders.clear();
  orders.clear();
}`,
  "cache.ts": `
export function wipe(cache) { cache.clear(); }`,
  "account.test.ts": `
import { OrderService } from "./orders";
describe("orders", () => { it("clears", () => { mock(OrderService).clear(); }); });`,

  "alone.ts": `
export function onlyHere() {}
export function callsIt() { onlyHere(); }`,
  "far.ts": `
export class Radio { tune() {} }`,
  "near.ts": `
export function hum(piano) { piano.tune(); }`,

  "lamp.ts": `
export class Lamp { glow() {} }`,
  "room.ts": `
import { Lamp } from "./lamp";
export function light(any) { new Lamp().glow(); any.glow(); }`,

  "stores.ts": `
function write() {}
export function makeStore() { return { save() { write(); } }; }
export function makeDraft() { return { save() {} }; }`,
  "form.ts": `
import { makeStore } from "./stores";
export function submit() { const { save } = makeStore(); save(); }`,

  "many.ts": `
export class Busy { ping() {} }`,
  "pings.ts": `
import { Busy } from "./many";
${numbered(32, (n) => `export function ping${n}(b) { b.ping(); b.ping(); b.ping(); b.ping(); }`)}`,
  "chain.ts": `
${numbered(12, (n) => `export class Link${n} { step${n}() { new Link${n + 1}().step${n + 1}(); } }`)}
export class Link12 { step12() {} }
export function all(x) { ${numbered(13, (n) => `x.step${n}();`)} }`,

  "a/twin.ts": "export function twin() {}",
  "b/twin.ts": "export function twin() {}",
  "b/other.ts": "export function twin() {}",
};

let root: string;

function run(...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, indexTs, ...args],
    {
      env: { ...process.env, CODEMAP_ROOT: root },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

const up = (target: string, ...args: string[]): ImpactResult =>
  JSON.parse(
    run("impact", target, "--direction", "up", "--json", ...args).stdout,
  );

const places = ({ possible_calls }: ImpactResult) =>
  possible_calls?.places.map(
    (p) =>
      `${p.file_path}:${p.line_start} ${p.caller_name} ${p.callee_name} x${p.calls} > ${p.may_call.join(", ")}`,
  );

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "impact-possible-")));
  writeFileSync(join(root, "package.json"), "{}");
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), `${text.trimStart()}\n`);
  }
  expect(run("--full").exitCode).toBe(0);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("impact: calls that may lead to a function of the walk", () => {
  it("names the places in files that import the class or its file, for each step", () => {
    const result = up("remove");
    expect(result.matches.map((m) => m.name)).toEqual(["clear", "clearAll"]);
    expect(places(result)).toEqual([
      "account.ts:5 closeAccount orderService.clear x1 > OrderService.clear",
      "account.ts:4 closeAccount cache.clear x1 > OrderService.clear",
      "audit.ts:2 audit openOrders().clear x1 > OrderService.clear",
      "lazy.ts:3 nightly orders.clear x2 > OrderService.clear",
      "account.test.ts:2 <module> mock().clear x1 > OrderService.clear",
    ]);
    expect(result.possible_calls?.steps).toEqual([
      {
        name: "OrderService.clear",
        file_path: "orders.ts",
        calls: 8,
        places: 5,
      },
    ]);
    expect(result.summary.terminated_by).toBe("callers_may_be_missing");
  });

  it("names a method with overloads once", () => {
    const { possible_calls } = up("clear");
    expect(possible_calls?.steps.map(({ name }) => name)).toEqual([
      "OrderService.clear",
    ]);
    expect(possible_calls?.places[0]?.may_call).toEqual(["OrderService.clear"]);
  });

  it("says exhausted when no call is left open", () => {
    const result = up("onlyHere");
    expect(result.summary.terminated_by).toBe("exhausted");
    expect(result.warning).toBeUndefined();
    expect(result.possible_calls).toBeUndefined();
  });

  it("counts a call in a file that doesn't know the class, and names no place", () => {
    const result = up("tune");
    expect(result.possible_calls).toEqual({
      places: [],
      steps: [{ name: "Radio.tune", file_path: "far.ts", calls: 1, places: 0 }],
    });
    expect(result.summary.terminated_by).toBe("callers_may_be_missing");
    expect(result.warning).toBe(
      "Callers may be missing from this list. Some calls have the name of a function of the list, on an object that codemap doesn't know: `possible_calls` counts them. In files that import the function, its class or its file, they add no caller.",
    );
  });

  it("names no place whose caller is in the list already", () => {
    const result = up("glow");
    expect(result.matches.map((m) => m.name)).toEqual(["light"]);
    expect(places(result)).toEqual([]);
    expect(result.warning).toEndWith("they add no caller.");
  });

  it("counts a function taken out of an object, and points to its creator", () => {
    const result = up("write");
    expect(places(result)).toEqual([
      "form.ts:2 submit save x1 > makeStore.save",
    ]);
    expect(result.warning).toEndWith(
      "One function creates an object that holds a function of the list (`created_by`). Who uses the object isn't listed: run impact for the creator.",
    );
  });

  it("looks only at functions whose callers were looked for", () => {
    const result = up("remove", "--depth", "1");
    expect(result.summary.terminated_by).toBe("depth");
    expect(result.possible_calls).toBeUndefined();
  });

  it("cuts long lists and counts the rest", () => {
    const ping = up("ping").possible_calls;
    expect(ping?.places).toHaveLength(30);
    expect(ping?.more_places).toBe(2);
    expect(ping?.steps).toEqual([
      {
        name: "Busy.ping",
        file_path: "many.ts",
        calls: 100,
        more_calls: true,
        places: 32,
      },
    ]);
    const chain = up("step12", "--depth", "0").possible_calls;
    expect(chain?.steps).toHaveLength(10);
    expect(chain?.more_steps).toBe(3);
  });

  it("comes last in the terminal and first over MCP", async () => {
    const lines = run("impact", "remove", "--direction", "up").stdout.trim();
    const warning =
      "Callers may be missing from this list. codemap can't tell what `orderService.clear` calls in account.ts:5, and 4 more places are like it. Read the places in `possible_calls`. Where one calls a function of the list, run impact for its `caller_name` too.";
    expect(lines.split("\n").at(-1)).toBe(`# ${warning}`);
    expect(lines).toContain(
      "account.ts:5 closeAccount: orderService.clear() may call OrderService.clear",
    );
    expect(lines).toContain("terminated_by=callers_may_be_missing");
    const [answer] = await askMcp(root, "impact", {
      target: "remove",
      direction: "up",
    });
    expect(answer).toStartWith(`{"warning":${JSON.stringify(warning)}`);
  });
});

describe("impact --in", () => {
  const inFile = (path: string) =>
    run("impact", "twin", "--in", path, "--json");

  it("takes a plain file name that fits one file", () => {
    const { target } = JSON.parse(inFile("other.ts").stdout) as ImpactResult;
    expect(target.matched_in).toEqual(["b/other.ts"]);
  });

  it("is an error that names the files when none fits", () => {
    const { exitCode, stdout } = inFile("a/other.ts");
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout)).toEqual({
      error:
        'No file "a/other.ts" defines "twin". Use the path of a file that does: a/twin.ts, b/other.ts, b/twin.ts.',
    });
  });

  it("is an error that names the files when several fit", () => {
    expect(JSON.parse(inFile("twin.ts").stdout)).toEqual({
      error:
        '2 files called "twin.ts" define "twin". Use the path of the one you mean: a/twin.ts, b/twin.ts.',
    });
  });

  it("is an error when nothing has the name, also over HTTP and MCP", async () => {
    const error = 'No indexed file defines "nobody".';
    const args = { target: "nobody", in: "a/twin.ts" };
    const [mcp] = await askMcp(root, "impact", args);
    expect(JSON.parse(mcp!)).toEqual({ error });
    const http = await askHttp(root, "impact", args);
    expect(http.status).toBe(400);
    expect(JSON.parse(http.body)).toEqual({ error });
  });
});
