import { commitProjectFiles, initGitRepository } from "./git-repo";

export const TEXT_FILES = {
  "README.md": "Uses localStorage.\n",
  "logo.bin": "\0localStorage\n",
  "src/App.vue": "<script>localStorage.x</script>\n",
  "src/a.ts": `import { Store } from "./data/store";

export function save(value: string) {
  localStorage.setItem("a", value); localStorage.length;
}
new Store();
localStorage.clear();
`,
  "src/a.test.ts": `import { test } from "bun:test";
test("keeps it", () => {
  localStorage.clear();
});
`,
  "src/data/store.ts": `export class Store {
  read() {
    return localStorage.getItem("a");
  }
}
`,
};

export function writeTextProject(root: string): void {
  initGitRepository(root);
  commitProjectFiles(root, "base", {
    ...TEXT_FILES,
    ".gitignore": ".codemap/index.db*\n.codemap/audit-cache\n",
  });
}
