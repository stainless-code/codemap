/**
 * Fails when /roadmap calls something an idea or in the making, and its issue on GitHub
 * is closed. It needs the network, and `GITHUB_TOKEN` or a signed-in `gh`.
 */
import { spawnSync } from "node:child_process";

import { parts, STATES } from "../pages/_roadmap/parts";

const closed = parts.filter(({ issue }) => {
  if (issue === undefined) return false;
  const { status, stdout, stderr } = spawnSync(
    "gh",
    ["api", `repos/stainless-code/codemap/issues/${issue}`, "--jq", ".state"],
    { encoding: "utf8" },
  );
  if (status !== 0) throw new Error(`Issue ${issue}: ${stderr}`);
  return stdout.trim() === "closed";
});

for (const { name, state, issue } of closed)
  console.error(
    `/roadmap: "${name}" is "${STATES[state].label}", but #${issue} is closed`,
  );
console.log(`check-roadmap: ${parts.length} parts, ${closed.length} problems`);
if (closed.length > 0) process.exitCode = 1;
