# PAtrick Project Skills (`skills/`)

This directory stores repository-local Agent Skills ([agentskills.io](https://agentskills.io) `SKILL.md` format) tailored for coding agents working in PAtrick:

- [`patrick-commit`](./patrick-commit/SKILL.md) — **Mandatory pre-commit workflow**: audits changed files against the Change Impact Matrix, updates [`wiki/`](../wiki/index.md) and [`AGENTS.md`](../AGENTS.md), verifies protected invariants, and runs `npm run lint:wiki` before every `git commit`.
- [`llmwiki`](./llmwiki/SKILL.md) — **Karpathy-pattern Markdown LLM Wiki maintainer**: defines the 3-layer wiki architecture (`raw sources` → `wiki/` → schema), page frontmatter/link conventions, and `init` / `ingest` / `sync-diff` / `query` / `lint` workflows.

Verification utility:

```sh
npm run lint:wiki
```
