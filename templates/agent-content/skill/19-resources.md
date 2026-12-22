---
topic: resources
when: Use when listing MCP/HTTP resources, wiring `agents init`, or copying SQL examples.
---

**Resources** — same URI set over MCP **and** HTTP (`GET /resources/{encoded-uri}` against `codemap serve`); identical resource bodies on both transports. Freshness split: `schema` / `skill` (index, topics, full) / `rule` / `mcp-instructions` lazy-cache per server process; `recipes` / `recipes/{id}` / `files/{path}` / `symbols/{name}` read live every call so recency fields and index mutations under `--watch` stay fresh.

- **`codemap://recipes`** — full catalog (same as `--recipes-json`). Each row carries `source: "bundled" | "project"`, optional `shadows: true`, plus `last_run_at` / `run_count` recency fields.
- **`codemap://recipes/{id}`** — one recipe `{id, description, body?, sql, actions?, source, shadows?, last_run_at, run_count}` (replaces `--print-sql <id>`).
- **`codemap://schema`** — DDL of every table in `<state-dir>/index.db` (default `.codemap/index.db`; cached after first read per server process; also in `codemap skill schema`). CLI twin: `codemap schema`.
- **`codemap://skill`** / **`codemap://skill/{topic}`** / **`codemap://skill/full`** / **`codemap://rule`** — this skill's topic index (`codemap skill`), one topic (`codemap skill <topic>`), the full skill (`codemap skill --full`), and the codemap rule (`codemap rule`).
- **`codemap://mcp-instructions`** — MCP initialize tool-selection playbook (also injected as `instructions` on handshake).
- **`codemap://files/{path}`** — per-file roll-up `{path, language, line_count, symbols, imports, exports, coverage}`; URI-encode path segments (MCP template uses `{+path}`). CLI twin: `codemap file <path>`. Live.
- **`codemap://symbols/{name}`** — exact-name lookup only → `{matches, disambiguation?}`; optional `?in=<path-prefix>` filter. CLI twin: `codemap symbols <name>`. Use **`show`** / **`snippet`** tools (or CLI `--query`) for field-qualified discovery. Live.

**Launching:** prefer **`codemap agents init --mcp --write`** — writes PM-aware spawn config with `mcp --watch`: the installed copy (`npx codemap`, `pnpm exec codemap`, `yarn exec codemap`, `bunx codemap`), else a dlx run of the `package.json` version (`x.y.z` or a pre-release, optionally `^` / `~`) or `@latest`. In CI or sandboxes, add **`--targets cursor,copilot`** (comma-separated integration ids) to write only those IDE configs; combine with **`--link-mode copy`** when rule mirrors must be copies. For machines with a global install, **`--mcp --write --mcp-invocation global`** writes configs that call plain `codemap` on PATH instead. Manual wiring: stdio command + args `mcp` (add `--watch` to keep the index warm); spawn `cwd` is the project root unless `--root` overrides. Do not assume global `codemap` on PATH.

**Determinism:** Bundled recipes use stable secondary **`ORDER BY`** tie-breakers (and ordered inner **`LIMIT`** samples where applicable). Prefer **`--recipe`** over pasting SQL when you need the maintained ordering. **Canonical SQL** is whatever **`codemap query --print-sql <id>`** or **`codemap query --recipes-json`** returns (single source in the CLI).

**Example: top files by dependency fan-out** (`fan-out`):

```sql
SELECT from_path, COUNT(*) AS deps
FROM dependencies
GROUP BY from_path
ORDER BY deps DESC, from_path ASC
LIMIT 10
```

**Same ranking, plus up to five sample targets per file** (`fan-out-sample`):

```sql
SELECT d.from_path,
  COUNT(*) AS deps,
  (SELECT GROUP_CONCAT(to_path, ' | ')
   FROM (SELECT to_path FROM dependencies d2 WHERE d2.from_path = d.from_path ORDER BY to_path ASC LIMIT 5))
    AS sample_targets
FROM dependencies d
GROUP BY d.from_path
ORDER BY deps DESC, d.from_path ASC
LIMIT 10
```

**JSON array samples (JSON1):** use **`codemap query --json --recipe fan-out-sample-json`** — or replace **`GROUP_CONCAT`** with **`json_group_array(to_path)`** in the inner subquery if your SQLite build has JSON1.
