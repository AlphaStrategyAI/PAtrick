---
name: llmwiki
description: "Build, query, ingest, and maintain PAtrick's Karpathy-pattern Markdown LLM Wiki (`wiki/`) from source code, design docs, and git diffs so coding agents understand the architecture immediately."
---

# `llmwiki` — PAtrick Persistent LLM Wiki Skill

This skill implements the **Karpathy LLM Wiki pattern** for the PAtrick repository: instead of making every future coding agent re-scan hundreds of source files and design docs from scratch, agents incrementally compile and maintain an interlinked Markdown knowledge base (`wiki/`) backed by verifiable repository source files.

## 1. Three-Layer Knowledge Architecture

| Layer | Repository Location | Ownership | Role |
|---|---|---|---|
| **Raw Sources (Read-Only Inputs)** | `apps/`, `packages/`, `scripts/`, `desktop/`, `deploy/`, `docs/requirements/`, `docs/plans/`, `docs/designs/`, `tests/` | Source-of-truth code & specs | Never modified by wiki operations; cited via YAML `sources:` |
| **Compiled Wiki** | [`wiki/`](../../wiki/index.md) (`index.md`, `overview.md`, `log.md`, `concepts/`, `modules/`, `operations/`) | **Maintained by LLM agents** | Durable, cross-referenced synthesis kept current with code |
| **Schema & Governance** | [`AGENTS.md`](../../AGENTS.md), [`skills/llmwiki/SKILL.md`](./SKILL.md), [`skills/PAtrick-commit/SKILL.md`](../PAtrick-commit/SKILL.md) | Co-evolved by human & agent | Defines structure, invariants, and commit synchronization rules |

## 2. Directory Layout & File Conventions

```text
wiki/
├── index.md              # Content catalog: links EVERY wiki page with a 1-line summary
├── overview.md           # High-level architecture map, mental model, and reading guide
├── log.md                # Append-only chronological record (`## [YYYY-MM-DD] <op> | <title>`)
├── concepts/             # Cross-cutting architectural designs & trade-offs
├── modules/              # Package/subsystem deep dives (storage, service, web, CLI/app)
└── operations/           # Engineering invariants, guardrails, testing & CI runbooks
```

### Mandatory Content Page Frontmatter

Every `.md` file inside `wiki/` **except** `wiki/index.md` and `wiki/log.md` MUST begin with YAML frontmatter:

```yaml
---
title: "Page Title"
category: concepts # overview | concepts | modules | operations
updated: 2026-12-07 # YYYY-MM-DD
sources:
  - apps/service/src/example.ts
  - docs/plans/example.md
tags: [topic, tag]
---
```

Rules:
1. Every entry in `sources:` MUST be a valid repository-relative file or directory path that currently exists in the checkout.
2. All Markdown links `[label](relative/path.md)` inside `wiki/` MUST use valid relative paths (`../modules/...` or `./...`) so GitHub, editors, Obsidian, and [`scripts/lint-wiki.mjs`](../../scripts/lint-wiki.mjs) resolve them reliably.
3. Every content page MUST appear in [`wiki/index.md`](../../wiki/index.md) and have at least one cross-reference link (`overview.md` or sibling pages).
4. Use Mermaid diagrams (`flowchart`, `sequenceDiagram`) where data/control flow clarifies subsystem interactions.
5. **Reconcile contradictions in place**: when newer code supersedes old behavior (e.g. `v2-lite` replacing Lima/Docker/Obsidian/budget-lock with host execution/`node:sqlite`/file-first Markdown/post-hoc spend), update the authoritative claim directly and explain historical context clearly rather than leaving conflicting claims.

### Chronological `wiki/log.md` Format

Append new entries chronologically (never delete historical log entries):

```markdown
## [YYYY-MM-DD] <operation> | <Short Summary>
- **Scope**: <affected pages or source paths>
- **Summary**: <what was compiled, updated, or fixed>
```

Valid `<operation>` tags: `init`, `ingest`, `commit-sync`, `query-capture`, `lint`.

## 3. Core Workflows

### A. `init` / Full Bootstrap
1. Inspect workspace packages, routes, migrations manifest, scripts, desktop targets, design docs (`docs/requirements/`, `docs/plans/`), and CI workflows (`.github/workflows/ci.yml`).
2. Create `wiki/overview.md`, topic pages under `wiki/concepts/`, `wiki/modules/`, `wiki/operations/`, `wiki/index.md`, and `wiki/log.md`.
3. Run `node scripts/lint-wiki.mjs` and fix any missing frontmatter, nonexistent `sources:`, orphan pages, or broken links.

### B. `ingest` (New Feature / Design Doc / Subsystem)
1. Read the raw source document (`docs/requirements/*.md`, `docs/plans/*.md`) and the concrete implementation files.
2. Update or create affected `wiki/` pages, refresh `updated:` dates and `sources:` lists, and update cross-references in `wiki/index.md` and `wiki/overview.md`.
3. Append an `ingest` entry to `wiki/log.md`.
4. Run `node scripts/lint-wiki.mjs`.

### C. `sync-diff` (Code Change Synchronization — Called by `PAtrick-commit`)
1. Inspect `git status --short` and `git diff` / `git diff --cached`.
2. Follow the Change Impact Matrix in [`skills/PAtrick-commit/SKILL.md`](../PAtrick-commit/SKILL.md) to identify impacted wiki pages.
3. Read changed source files directly; never guess function names, routes, SQL tables, or CLI flags from memory.
4. Update affected wiki pages (`updated:`, `sources:`, prose, tables, diagrams), update `wiki/index.md` if pages were added/renamed/summarized differently, and append a `commit-sync` entry to `wiki/log.md`.
5. Run `node scripts/lint-wiki.mjs`.

### D. `query` (Using the Wiki to Answer or Design Changes)
1. Read [`AGENTS.md`](../../AGENTS.md) and [`wiki/index.md`](../../wiki/index.md) first to locate relevant pages instead of grepping blindly.
2. Read the linked `wiki/` pages, then inspect the cited `sources:` files in code before making edits.
3. If an exploration yields a durable architectural insight, capture it back into the relevant wiki page and log a `query-capture` entry.

### E. `lint` (Health & Drift Audit)
1. Run `node scripts/lint-wiki.mjs` (or `npm run lint:wiki`).
2. Verify no stale file references, no unindexed pages, no orphan pages, no contradictions with current `package.json` scripts or migration count, and append a `lint` entry to `wiki/log.md` if fixes were applied.
