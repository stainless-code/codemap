import { expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { applyDiffPayload } from "./application/apply-engine";
import type { ApplyJsonPayload } from "./application/apply-engine";
import { hashContent } from "./hash";
import { tempDirs } from "./test-helpers/temp-dirs";

type TextOrBytes = string | number[];

interface ApplyCase {
  name: string;
  files: Record<string, TextOrBytes>;
  links?: Record<string, string>;
  indexed_texts?: Record<string, string>;
  dry_run?: boolean;
  rows: Record<string, unknown>[];
  answer?: ApplyJsonPayload;
  changed_files?: Record<string, string>;
}

const FILE = join(
  import.meta.dir,
  "../rust/crates/codemap_edits/tests/apply.json",
);
const cases = JSON.parse(readFileSync(FILE, "utf8")) as ApplyCase[];
const tempDir = tempDirs();

function run({ files, links, indexed_texts, dry_run, rows }: ApplyCase) {
  const root = join(realpathSync(tempDir("codemap-apply-case-")), "project");
  mkdirSync(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      typeof text === "string" ? text : Buffer.from(text),
    );
  }
  for (const [path, target] of Object.entries(links ?? {})) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path));
  }
  const hashes = new Map(
    Object.entries(indexed_texts ?? {}).map(([path, text]) => [
      path,
      hashContent(text),
    ]),
  );
  const answer = applyDiffPayload({
    rows,
    projectRoot: root,
    dryRun: dry_run === true,
    ...(indexed_texts && { indexedContentHash: (path) => hashes.get(path) }),
  });
  const changed = Object.entries(files).flatMap(([path, before]) => {
    const text = readFileSync(join(root, path), "utf8");
    return typeof before !== "string" || text === before ? [] : [[path, text]];
  });
  return {
    answer,
    changed_files: Object.fromEntries(changed) as Record<string, string>,
  };
}

test.skipIf(process.platform === "win32")(
  "the Rust version has to write the same",
  () => {
    const results = cases.map((one) => ({ ...one, ...run(one) }));
    if (process.env["UPDATE_CASES"]) {
      writeFileSync(FILE, `${JSON.stringify(results, null, 2)}\n`);
    }
    expect(results).toEqual(
      JSON.parse(readFileSync(FILE, "utf8")) as typeof results,
    );
  },
);
