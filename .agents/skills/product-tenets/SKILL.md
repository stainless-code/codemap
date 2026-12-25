---
name: product-tenets
description: Where the Codemap tenets (the product north-star) are written down, and how to use them. Use when making a design, API, or architecture decision, evaluating a trade-off, justifying a feature, or writing/reviewing a docs/plans entry.
---

# Product tenets (north-star)

Read both before you decide; neither is repeated here:

- **What Codemap promises its users:** the public page [`tenets.mdx`](../../../apps/docs/content/concepts/tenets.mdx) (`/concepts/tenets`). It is the source for the tenets.
- **What follows for the product:** [`roadmap.md § Non-goals (v1)`](../../../docs/roadmap.md#non-goals-v1), with the moats, their reviewer tests, and the floors: SQL as the API, no LLM or embeddings, no daemon for one-shot commands. Non-goals are a product floor, not a backlog in disguise.

## Using the tenets

- When a proposal conflicts with a tenet, say why and how the conflict is justified (a `docs/plans/` entry for new surface, inline for a line-level change). Maintainers use the tenets as a PR checklist.
- When a change makes a sentence on the page untrue, change the page in the same PR. When it changes an answer shown there, run the example again and paste the new answer.
- Peer-tool design is **not** a tenet. Reach for the underlying spec, not a rival's implementation ([`plan-pr-inspiration-discipline`](../../rules/plan-pr-inspiration-discipline.md)).

## Reference

- [`architecture-priming`](../../rules/architecture-priming.md) — STOP signals for structurally significant changes.
- [`improve-codebase-architecture`](../improve-codebase-architecture/SKILL.md) · [`docs/architecture.md`](../../../docs/architecture.md)
- [`docs-voice`](../docs-voice/SKILL.md) — public docs tone + peer framing (Canonical patterns).
