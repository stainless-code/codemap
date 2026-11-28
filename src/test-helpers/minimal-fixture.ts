import { afterAll } from "bun:test";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Give a suite its own fixture and index, including any generated inputs. */
export function isolatedMinimalFixture(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "codemap-minimal-"));
  const source = join(import.meta.dir, "../../fixtures/minimal");
  cpSync(source, dir, {
    recursive: true,
    filter: (path) => !/[/\\]\.codemap[/\\](index\.db.*|.*\.lock)$/.test(path),
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
