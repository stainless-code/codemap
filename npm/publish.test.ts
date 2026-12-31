import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { stepsFor } from "./claim-names";
import { PACKAGE } from "./platforms";
import { checkTag, publish } from "./publish";

setDefaultTimeout(60_000);

const PREVIEW = "1.2.3-next.0";
const PLATFORMS = [`${PACKAGE}-linux-x64-musl`, `${PACKAGE}-win32-x64`];

const work = mkdtempSync(join(tmpdir(), "codemap-publish-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** What came in, and a file only after this many questions for it. */
const published = new Map<string, { tag: string; questions: number }>();
const order: string[] = [];
let isSlow = false;

const registry = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { origin, pathname } = new URL(request.url);
    const [name = "", file] = decodeURIComponent(pathname.slice(1)).split(
      "/-/",
    );
    if (request.method === "PUT") {
      const body = (await request.json()) as {
        "dist-tags": Record<string, string>;
      };
      order.push(name);
      const tag = Object.keys(body["dist-tags"]).join();
      published.set(name, { tag, questions: 0 });
      return Response.json({ ok: true }, { status: 201 });
    }
    const found = published.get(name);
    if (!found) return Response.json({}, { status: 404 });
    if (file) {
      found.questions += 1;
      const isReady = !isSlow || found.questions > 3;
      return new Response(null, { status: isReady ? 200 : 404 });
    }
    const dist = { tarball: `${origin}/${name}/-/file.tgz` };
    return Response.json({ versions: { [PREVIEW]: { dist } } });
  },
});
afterAll(() => registry.stop(true));

beforeEach(() => {
  published.clear();
  order.length = 0;
  isSlow = false;
});

let releases = 0;

function release({ version = PREVIEW, left = "" } = {}) {
  const packages = join(work, String(releases++));
  const write = (name: string, manifest: object) => {
    const folder = join(packages, name.replace("@stainless-code/", ""));
    mkdirSync(folder, { recursive: true });
    const text = JSON.stringify({ name, version, ...manifest });
    writeFileSync(join(folder, "package.json"), text);
  };
  for (const name of PLATFORMS) if (name !== left) write(name, {});
  const optionalDependencies = Object.fromEntries(
    PLATFORMS.map((name) => [name, version]),
  );
  write(PACKAGE, { optionalDependencies });
  const said: string[] = [];
  const settings = join(work, "npmrc");
  const { host } = registry.url;
  writeFileSync(settings, `//${host}/:_authToken=nobody\n`);
  return {
    said,
    packages,
    tag: "next",
    isReal: true,
    registry: registry.url.origin,
    args: ["--userconfig", settings],
    say: (line: string) => said.push(line),
    pauseMs: 5,
    longestMs: 5_000,
  };
}

// Nobody publishes from Windows, where npm is a script for a shell.
describe.skipIf(process.platform === "win32")("publishing", () => {
  test("the main package comes last, once the files of the others are there", async () => {
    isSlow = true;
    const one = release();
    await publish(one);
    // Side by side, so any of them can be the first one.
    expect(order.slice(0, -1).toSorted()).toEqual(PLATFORMS.toSorted());
    expect(order.at(-1)).toBe(PACKAGE);
    expect(one.said.join("\n")).toContain("waiting for npm: ");
    expect([...published.values()].map(({ tag }) => tag)).toEqual([
      "next",
      "next",
      "next",
    ]);
  });

  test("a second start publishes only what is missing", async () => {
    published.set(PLATFORMS[0]!, { tag: "next", questions: 0 });
    await publish(release());
    expect(order).toEqual([PLATFORMS[1]!, PACKAGE]);
  });

  test("without the word for it, nothing is published", async () => {
    const one = release();
    await publish({ ...one, isReal: false });
    expect(order).toEqual([]);
    expect(one.said.at(-1)).toStartWith("nothing was published. 3 packages");
  });

  test("the main package isn't published when npm never serves the others", async () => {
    isSlow = true;
    const one = publish({ ...release(), longestMs: 0 });
    expect(one).rejects.toThrow("npm still doesn't serve");
    await one.catch(() => {});
    expect(order.toSorted()).toEqual(PLATFORMS.toSorted());
  });

  test("a platform is missing, or has another version", () => {
    const missing = publish(release({ left: PLATFORMS[1] }));
    expect(missing).rejects.toThrow(`don't belong to ${PACKAGE}@${PREVIEW}`);
  });
});

test("a preview can't be latest, and a release only that", () => {
  expect(() => checkTag(PREVIEW, "latest")).toThrow("is a preview");
  expect(() => checkTag("1.2.3", "next")).toThrow("is a release");
  checkTag(PREVIEW, "next");
  checkTag("1.2.3", "latest");
});

test("only names that npm doesn't know are made, and all get the trust", () => {
  const steps = stepsFor([...PLATFORMS, PACKAGE], new Set([PACKAGE]));
  expect(steps.map(({ publish }) => publish !== undefined)).toEqual([
    true,
    true,
    false,
  ]);
  for (const { name, trust } of steps) {
    expect(trust.join(" ")).toStartWith(
      `npm trust github ${name} --file rust-release.yml --repo stainless-code/codemap --env npm --allow-publish`,
    );
  }
});
