import { describe, expect, it, spyOn } from "bun:test";

import type { IngestChurnRunOk } from "../application/ingest-churn-run";
import {
  ingestChurnEnvelope,
  ingestChurnSummary,
  printIngestChurnCmdHelp,
} from "./cmd-ingest-churn";

const okResult: IngestChurnRunOk = {
  ok: true,
  ingested: 3,
  preserved_unindexed: 2,
  skipped_unindexed: 2,
  shadowed: 1,
  sourcePath: "/tmp/churn.json",
};

describe("ingestChurnEnvelope", () => {
  it("publishes preserved_unindexed, its deprecated alias and shadowed", () => {
    expect(ingestChurnEnvelope(okResult)).toEqual({
      ingested: 3,
      preserved_unindexed: 2,
      skipped_unindexed: 2,
      shadowed: 1,
      sourcePath: "/tmp/churn.json",
    });
  });

  it("keeps the alias identical to preserved_unindexed", () => {
    const envelope = ingestChurnEnvelope(okResult);
    expect(envelope.skipped_unindexed).toBe(envelope.preserved_unindexed);
  });
});

describe("ingestChurnSummary", () => {
  it("reports preserved rows as preserved, never as skipped", () => {
    const line = ingestChurnSummary(okResult);
    expect(line).toContain("3 file_churn rows");
    expect(line).toContain("2 rows preserved outside the current index");
    expect(line).toContain("1 shadowed by a Git/config row");
    expect(line).not.toContain("skipped");
  });

  it("omits the parenthetical when nothing is preserved or shadowed", () => {
    expect(
      ingestChurnSummary({
        ...okResult,
        preserved_unindexed: 0,
        shadowed: 0,
      }),
    ).toBe("  Ingested 3 file_churn rows from /tmp/churn.json");
  });
});

describe("printIngestChurnCmdHelp", () => {
  it("advertises preserved_unindexed, the deprecated alias and shadowed", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      printIngestChurnCmdHelp();
      const help = log.mock.calls.map((c) => String(c[0])).join("\n");
      expect(help).toContain('"preserved_unindexed": K');
      expect(help).toContain('"shadowed": M');
      expect(help).toContain("deprecated alias of `preserved_unindexed`");
      expect(help).toContain("preserved and apply once the path is indexed");
    } finally {
      log.mockRestore();
    }
  });
});
