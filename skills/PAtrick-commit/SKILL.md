---
name: PAtrick-commit
description: "Mandatory pre-commit skill for PAtrick. Invoke before every `git commit` to audit diffs, keep `wiki/` and `AGENTS.md` synchronized with code/architecture changes, verify invariants, and pass `npm run lint:wiki`."
---

# `PAtrick-commit` — Pre-Commit Wiki & `AGENTS.md` Sync Skill

**Rule**: Before executing `git commit` in PAtrick, the coding agent MUST invoke this skill so [`wiki/`](../../wiki/index.md) and [`AGENTS.md`](../../AGENTS.md) never drift behind code, schema, route, CLI, or architectural changes.

When modifying wiki files, follow every formatting, frontmatter, linking, and logging rule defined in [`skills/llmwiki/SKILL.md`](../llmwiki/SKILL.md).

## 1. Inspect What Changed

Run read-only git inspection against both staged and unstaged edits:

```sh
git status --short
git diff --cached --stat
git diff --stat
```

Examine the actual diffs for any modified architecture, interfaces, migrations, routes, scripts, workflows, or design docs before deciding what needs updating.

## 2. Change Impact Matrix (Files → Targets to Check/Update)

| Changed Paths | Impacted `wiki/` Pages | Check `AGENTS.md`? |
|---|---|---|
| `packages/storage/migrations/*`, `packages/storage/src/{database,node-sqlite}.ts` | [`wiki/modules/storage-and-migrations.md`](../../wiki/modules/storage-and-migrations.md) | Yes — update migration count/latest file or SQLite rules if changed |
| `packages/storage/src/markdown-store.ts`, `apps/service/src/routes/workspace-docs.ts` | [`wiki/concepts/file-first-markdown-workspace.md`](../../wiki/concepts/file-first-markdown-workspace.md) | Only if workspace layout/FTS contract changed |
| `apps/service/src/{local-engine,local-passes,local-runtime}.ts` | [`wiki/concepts/embedded-passes-engine.md`](../../wiki/concepts/embedded-passes-engine.md) | Only if coordination model / slot / hop rules changed |
| `packages/executor/**`, `apps/service/src/{work-orchestrator,local-consultation-backend}.ts` | [`wiki/concepts/dual-mode-ai-execution.md`](../../wiki/concepts/dual-mode-ai-execution.md) | Only if default execution/quota semantics changed |
| `apps/service/src/{local-setup,server}.ts`, `apps/service/src/routes/setup.ts` | [`wiki/concepts/zero-block-onboarding.md`](../../wiki/concepts/zero-block-onboarding.md), [`wiki/modules/service-http-api.md`](../../wiki/modules/service-http-api.md) | Only if startup/port/setup contract changed |
| `apps/service/src/routes/*`, `factory.ts`, `auth.ts` | [`wiki/modules/service-http-api.md`](../../wiki/modules/service-http-api.md), [`wiki/concepts/security-and-trust-profiles.md`](../../wiki/concepts/security-and-trust-profiles.md) | Only if trust profile or route mounting rules changed |
| `apps/web/src/**` | [`wiki/modules/web-workbench.md`](../../wiki/modules/web-workbench.md) | Only if `navigation.ts` 8+6 contract or UI routes changed |
| `scripts/*`, `desktop/macos/*`, `package.json` | [`wiki/modules/installer-cli-and-macos-app.md`](../../wiki/modules/installer-cli-and-macos-app.md), [`wiki/modules/monorepo-packages.md`](../../wiki/modules/monorepo-packages.md) | Yes — update documented commands/scripts/Node compatibility rules |
| `deploy/**`, `packages/host/**`, `packages/integrations/feishu/*` | [`wiki/concepts/security-and-trust-profiles.md`](../../wiki/concepts/security-and-trust-profiles.md), [`wiki/operations/invariants-and-guardrails.md`](../../wiki/operations/invariants-and-guardrails.md) | Yes — if protected boundary or release gate rules changed |
| `docs/requirements/*`, `docs/plans/*` | [`wiki/overview.md`](../../wiki/overview.md) + matching `wiki/concepts/*` | Only if core product/architecture baseline changed |
| `.github/workflows/*`, `tests/**`, `eslint.config.js`, `tsconfig.json` | [`wiki/operations/testing-and-ci.md`](../../wiki/operations/testing-and-ci.md), [`wiki/operations/invariants-and-guardrails.md`](../../wiki/operations/invariants-and-guardrails.md) | Yes — if verification gates or CI/TS constraints changed |
| `skills/**` | [`wiki/modules/monorepo-packages.md`](../../wiki/modules/monorepo-packages.md) | Yes — update Skills inventory in `AGENTS.md` |

## 3. Synchronization Procedure

1. **Apply `llmwiki` `sync-diff`**:
   - Open every impacted `wiki/` page listed above.
   - Update behavioral descriptions, API tables, file path links, YAML `sources:` (especially adding newly created files and removing deleted/renamed files), and bump `updated: YYYY-MM-DD`.
   - If a brand-new subsystem or architectural pattern was introduced, create a focused new `.md` page under `wiki/concepts/`, `wiki/modules/`, or `wiki/operations/` and register it in [`wiki/index.md`](../../wiki/index.md) and [`wiki/overview.md`](../../wiki/overview.md).
   - Append one concise chronological entry to [`wiki/log.md`](../../wiki/log.md):
     ```markdown
     ## [YYYY-MM-DD] commit-sync | <Commit topic summary>
     - **Commit Scope**: <key files/subsystems changed>
     - **Wiki Updates**: <updated/added pages, or "Confirmed existing pages remain accurate">
     ```
   - *Purely cosmetic/typo/test-internal commits*: verify zero `sources:` paths are broken and zero wiki facts changed before skipping unnecessary page rewrites (you still run step 5 below).

2. **Check & Update `AGENTS.md` When Needed**:
   - Keep `AGENTS.md` concise and high-signal (detailed explanations belong in `wiki/`).
   - Update `AGENTS.md` ONLY when code changes affect architectural rules, monorepo structure, invariants, database/SQLite rules, Node/TS compatibility, verification commands, or local skills.

3. **Safety Check Against Read-Only / Protected Files**:
   Verify `git diff --cached --name-only` and `git diff --name-only` do NOT unintentionally alter locked contracts:
   - `docs/designs/**`, `design-inputs.lock.json`, `release-evidence/**`, `LICENSE`
   - `packages/integrations/feishu/provider-https.ts`
   - `upstream.lock.json` (`productionPath.targets` must remain `['registered-mac']`)
   - `README.md` / `README.zh-CN.md` (strictly guarded by `tests/unit/T28.test.ts`)
   - `apps/web/src/app/navigation.ts` (8 primary nav + 6 settings items contract)
   - Existing migrations `0002`–`0034` (append `0035+` + update `manifest.json` + update `tests/integration/T02.test.ts` instead of editing historical SQL).

4. **Run Pre-Commit Gates**:
   ```sh
   npm run lint:wiki
   npm run lint
   npm run typecheck
   ```
   Also run affected Vitest suites (and `npm run test:t00` if `design-inputs.lock.json`, `upstream.lock.json`, or migrations changed; `tests/unit/T28.test.ts` if `package.json`, `navigation.ts`, or docs/settings changed).

5. **Stage Synced Documentation & Commit**:
   Include all modified/created `wiki/` files and `AGENTS.md` in the `git add` set for the commit so documentation and code always travel together in git history.
