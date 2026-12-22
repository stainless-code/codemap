import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// The published installers are the release scripts themselves, copied into
// the built site at build time — never committed as a second copy.
const repoRoot = join(import.meta.dirname, "../../..");
const publicDir = join(import.meta.dirname, "../public");

for (const name of ["install.sh", "install.ps1"]) {
  const source = join(repoRoot, "scripts", name);
  if (!existsSync(source)) {
    console.error(`copy-installers: missing ${source}`);
    process.exit(1);
  }
  copyFileSync(source, join(publicDir, name));
  console.log(`copy-installers: ${name}`);
}
