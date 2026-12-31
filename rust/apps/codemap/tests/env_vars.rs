//! Which environment variables the code reads, in every way to write it, and
//! where the project declares them.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::path::{Path, PathBuf};

use project::codemap;
use serde_json::{Map, Value, json};
use tempfile::TempDir;

fn project(files: &Value) -> (TempDir, PathBuf) {
    let (folder, top) = project::make(true);
    let step = json!({ "write": files, "commitAllAt": "2026-01-02T00:00:00Z" });
    serde_json::from_value::<project::Step>(step).unwrap().apply(&top);
    (folder, top)
}

/// The variable, how often it is read, and the columns with words.
fn variables(root: &Path) -> Vec<String> {
    let answer = codemap(root, &["query", "--json", "--recipe", "env-var-audit"]);
    let rows: Vec<Map<String, Value>> = serde_json::from_str(&answer.out).unwrap();
    let mut lines: Vec<String> = rows
        .iter()
        .map(|row| {
            let text = |column: &str| row[column].as_str().unwrap_or("-").to_owned();
            let words = ["read_from", "first_use", "declared_at"].map(text).join(" ");
            format!("{} {} {words}", text("env_var"), row["uses"])
        })
        .collect();
    lines.sort_unstable();
    lines
}

#[test]
fn every_way_to_read_a_variable_counts() {
    let (_folder, root) = project(&json!({
        "node.ts": "\
export const a = [process.env.DOT, process.env[\"TEXT\"], process.env?.MAYBE, globalThis.process.env.GLOBAL];
const { TAKEN, RENAMED: other = \"x\", ...rest } = process.env;
export const env = process.env;
export const b = [env.HELD, env?.HELD_MAYBE, other, rest];
const own = { env: { NOT_ONE: 1 } };
export const c = own.env.NOT_ONE;
",
        "other.ts": "import { env } from \"./node\";\nexport const d = env.FROM_AFAR;\nexport function e(env: { NO: 1 }) { return env.NO; }\n",
        "bun.ts": "export const f = Bun.env.BUN;\n",
        "deno.ts": "export const g = [Deno.env.get(\"DENO\"), Deno.env.has(\"DENO\"), Deno.env.toObject()];\n",
        "vite.ts": "\
export const h = [import.meta.env.VITE_URL, import.meta.env[\"VITE_KEY\"], (import.meta as any).env.VITE_ANY];
const { VITE_TAKEN, MODE } = import.meta.env;
export const i = [import.meta.env.DEV, import.meta.env.BASE_URL, import.meta.env.SSR, import.meta.env.PROD];
",
        "vite.config.ts": "\
import { loadEnv } from \"vite\";
export default ({ mode }) => {
  const env = loadEnv(mode, process.cwd(), \"\");
  return { port: env.PORT, url: env.VITE_URL };
};
",
        "own.ts": "import { loadEnv } from \"./load\";\nconst env = loadEnv();\nexport const j = env.NOT_FROM_VITE;\n",
        "load.ts": "export const loadEnv = () => ({ NOT_FROM_VITE: 1 });\n",
        "Page.vue": "<script setup>\nconst url = import.meta.env.VITE_PAGE;\n</script>\n<template>{{ url }}</template>\n",
        "Page.astro": "---\nconst key = process.env.PAGE_KEY;\n---\n<p>{key} process.env.EXAMPLE</p>\n",
    }));
    let expected = [
        "BUN 1 process bun.ts:1 -",
        "DENO 2 process deno.ts:1 -",
        "DOT 1 process node.ts:1 -",
        "FROM_AFAR 1 process other.ts:2 -",
        "GLOBAL 1 process node.ts:1 -",
        "HELD 1 process node.ts:4 -",
        "HELD_MAYBE 1 process node.ts:4 -",
        "MAYBE 1 process node.ts:1 -",
        "PAGE_KEY 1 process Page.astro:2 -",
        "PORT 1 process vite.config.ts:4 -",
        "RENAMED 1 process node.ts:2 -",
        "TAKEN 1 process node.ts:2 -",
        "TEXT 1 process node.ts:1 -",
        "VITE_ANY 1 import.meta.env vite.ts:1 -",
        "VITE_KEY 1 import.meta.env vite.ts:1 -",
        "VITE_PAGE 1 import.meta.env Page.vue:2 -",
        "VITE_TAKEN 1 import.meta.env vite.ts:2 -",
        "VITE_URL 2 both vite.config.ts:4 -",
    ];
    assert_eq!(variables(&root), expected);
}

#[test]
fn a_file_or_a_type_declares_a_variable_and_no_value_is_shown() {
    let (_folder, root) = project(&json!({
        ".gitignore": ".env.local\n",
        ".env.example": "# Comment\nPORT=80\nexport TOKEN = sesame\nexported=1\n",
        ".env.local": "HIDDEN=sesame\n",
        "docker.env": "PORT=81\nDOCKER=1\n",
        "env.d.ts": "\
interface ImportMetaEnv { readonly VITE_URL: string; readonly NAME: string }
declare namespace NodeJS { interface ProcessEnv { TYPED: string; PORT: string } }
",
        "a.ts": "\
const { PORT, TOKEN, exported, HIDDEN, DOCKER, TYPED, NAME } = process.env;
export const url = import.meta.env.VITE_URL;
",
    }));
    let expected = [
        "DOCKER 1 process a.ts:1 docker.env:2",
        "HIDDEN 1 process a.ts:1 -",
        "NAME 1 process a.ts:1 -",
        "PORT 1 process a.ts:1 .env.example:2",
        "TOKEN 1 process a.ts:1 .env.example:3",
        "TYPED 1 process a.ts:1 env.d.ts:2",
        "VITE_URL 1 import.meta.env a.ts:2 env.d.ts:1",
        "exported 1 process a.ts:1 .env.example:4",
    ];
    assert_eq!(variables(&root), expected);
    let all = codemap(&root, &["query", "--json", "SELECT * FROM env_file_variables"]);
    assert!(all.out.contains("TOKEN") && !all.out.contains("sesame"), "{}", all.out);
}
