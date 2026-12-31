#!/usr/bin/env bun
/**
 * A registry on this machine that looks like npm after the packed packages were
 * published as `next`: our packages also have the versions that npm has, and all
 * others come from npm itself. Nothing is published.
 *
 *   bun npm/local-registry.ts <out of npm/pack.ts> [<port>]
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const NPM = "https://registry.npmjs.org";

interface Manifest {
  name: string;
  version: string;
}

/** What npm says about a package. */
interface Page {
  "dist-tags": Record<string, string>;
  versions: Record<string, object>;
  time?: Record<string, string>;
}

async function packAll(folder: string) {
  const packed = new Map<string, { manifest: Manifest; bytes: Buffer }>();
  const into = mkdtempSync(join(tmpdir(), "codemap-tarballs-"));
  // On Windows, npm is a script that only a shell can start.
  const shell = process.platform === "win32" ? ["cmd", "/c"] : [];
  try {
    for (const name of readdirSync(folder)) {
      const from = join(folder, name);
      const command = ["npm", "pack", "--silent", "--pack-destination", into];
      const { stdout, stderr, success } = Bun.spawnSync(
        [...shell, ...command],
        { cwd: from },
      );
      if (!success) throw new Error(`npm pack ${name}: ${stderr.toString()}`);
      const file = stdout.toString().trim().split("\n").at(-1)!;
      const manifest = JSON.parse(
        readFileSync(join(from, "package.json"), "utf8"),
      ) as Manifest;
      const bytes = readFileSync(join(into, file));
      packed.set(manifest.name, { manifest, bytes });
    }
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
  return packed;
}

/** `out` is what npm/pack.ts made. */
export async function startRegistry(out: string, port = 0) {
  const packed = await packAll(join(resolve(out), "npm"));
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(request) {
      const { origin, pathname, search } = new URL(request.url);
      const [name = "", file] = decodeURIComponent(pathname.slice(1)).split(
        "/-/",
      );
      const own = packed.get(name);
      // npm also asks here for the files of versions that only npm has.
      if (!own || (file && file !== `${own.manifest.version}.tgz`)) {
        const accept = request.headers.get("accept") ?? "*/*";
        const answer = await fetch(`${NPM}${pathname}${search}`, {
          method: request.method,
          headers: { accept, "content-type": "application/json" },
          body: request.method === "GET" ? undefined : await request.text(),
        });
        const type = answer.headers.get("content-type") ?? "application/json";
        return new Response(await answer.arrayBuffer(), {
          status: answer.status,
          headers: { "content-type": type },
        });
      }
      const { manifest, bytes } = own;
      if (file) return new Response(new Uint8Array(bytes));
      const { version } = manifest;
      const known = await fetch(`${NPM}/${name.replace("/", "%2f")}`);
      const page: Page = known.ok
        ? ((await known.json()) as Page)
        : { "dist-tags": { latest: version }, versions: {} };
      const hash = (kind: string, as: "hex" | "base64") =>
        createHash(kind).update(bytes).digest(as);
      const dist = {
        tarball: `${origin}/${name}/-/${version}.tgz`,
        integrity: `sha512-${hash("sha512", "base64")}`,
        shasum: hash("sha1", "hex"),
      };
      return Response.json({
        ...page,
        name,
        "dist-tags": { ...page["dist-tags"], next: version },
        versions: { ...page.versions, [version]: { ...manifest, dist } },
        // Old enough for package managers that wait some days.
        time: { ...page.time, [version]: "2026-01-01T00:00:00.000Z" },
      });
    },
  });
  return { packed, server, url: server.url.origin };
}

if (import.meta.main) {
  const [out, port] = process.argv.slice(2);
  if (!out) {
    console.error(
      "usage: bun npm/local-registry.ts <out of npm/pack.ts> [<port>]",
    );
    process.exit(1);
  }
  console.log((await startRegistry(out, Number(port ?? 0))).url);
}
