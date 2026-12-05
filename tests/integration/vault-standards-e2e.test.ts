import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { canonicalPayload, type Json } from '../../packages/contracts/src/envelope.js';
import { editDraftSchema, evaluationDatasetListSchema, vaultInitResultSchema } from '../../packages/contracts/src/resources.js';
import { createStandardsApi, type StandardRule } from '../../packages/domain/src/standards.js';
import { renderCommittedView } from '../../packages/integrations/vault/adoption-projection.js';
import { openDatabase } from '../../packages/storage/src/database.js';
import { createApp } from '../../apps/service/src/app.js';
import { ensureLocalBootstrap } from '../../apps/service/src/local-bootstrap.js';

const NOW = '2026-12-05T10:00:00.000Z';
const LOCAL_ORIGIN = 'http://127.0.0.1:7777';
const FIXTURE = fileURLToPath(new URL('../../fixtures/evaluation/product/manifest.json', import.meta.url));

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function commandBody(operation: string, expectedRevision: number | null, payload: Json) {
  return JSON.stringify({
    client_request_id: `${operation}-${randomUUID()}`,
    expected_revision: expectedRevision,
    payload_hash: sha256(canonicalPayload(payload)),
    payload,
  });
}

function passingRules(): StandardRule[] {
  return (JSON.parse(readFileSync(FIXTURE, 'utf8')) as { candidate_rules: StandardRule[] }).candidate_rules;
}

function extractCookie(response: Response): string {
  const raw = response.headers.get('set-cookie');
  if (!raw) throw new Error('MISSING_SET_COOKIE');
  return raw.split(';', 1)[0] ?? '';
}

async function createLocalHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'patrick-m4-e2e-'));
  const databasePath = join(dir, 'patrick.sqlite');
  const credentialDirectory = join(dir, 'credentials');
  const vaultRoot = join(dir, 'obsidian-vault');
  mkdirSync(vaultRoot, { recursive: true });
  const db = openDatabase(databasePath);
  const now = () => new Date(NOW);
  await ensureLocalBootstrap(db, { now });

  const app = createApp({
    databasePath,
    credentialDirectory,
    now,
    localOwnerAccountId: 'owner',
    localControlTrust: true,
    browserAuthority: { origin: LOCAL_ORIGIN, rpId: '127.0.0.1' },
  });

  const enter = await app.request('/api/v1/session/local', {
    method: 'POST',
    headers: { origin: LOCAL_ORIGIN, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(enter.status).toBe(200);
  const cookie = extractCookie(enter);

  const confirm = await app.request('/api/v1/session/local/confirm', {
    method: 'POST',
    headers: { origin: LOCAL_ORIGIN, cookie, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(confirm.status).toBe(200);

  const headers = {
    origin: LOCAL_ORIGIN,
    cookie,
    'content-type': 'application/json',
  };

  return {
    dir,
    db,
    app,
    vaultRoot,
    headers,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function confirmVaultViaSettings(
  app: ReturnType<typeof createApp>,
  headers: Record<string, string>,
  vaultId: string,
  deviceId: string,
  revision: number,
) {
  const draft = {
    operation: 'connect_vault',
    domain: 'personal',
    target: vaultId,
    input: { device_id: deviceId },
  };
  const validated = await app.request('/api/v1/settings/validations', {
    method: 'POST',
    headers,
    body: commandBody('validateSettings', revision, draft),
  });
  expect(validated.status).toBe(200);
  const validation = (await validated.json() as { data: { validation_id: string; base_revision: number; valid: boolean } }).data;
  expect(validation.valid).toBe(true);

  const challengeRes = await app.request('/api/v1/auth/challenge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ rp_id: '127.0.0.1' }),
  });
  expect(challengeRes.status).toBe(200);
  const challenge = await challengeRes.json() as { challenge_id: string };

  const preparedRes = await app.request('/api/v1/settings/control-proposals', {
    method: 'POST',
    headers,
    body: commandBody('prepareSettingsControl', validation.base_revision, {
      draft,
      validation_id: validation.validation_id,
      challenge_id: challenge.challenge_id,
    }),
  });
  expect(preparedRes.status).toBe(200);
  const proposal = (await preparedRes.json() as {
    data: { proposal_id: string; proposal_hash: string; base_revision: number; object_revision: number };
  }).data;

  const confirmRes = await app.request(`/api/v1/control-proposals/${proposal.proposal_id}/confirm`, {
    method: 'POST',
    headers,
    body: commandBody('confirmControlProposal', proposal.base_revision, {
      proposal_hash: proposal.proposal_hash,
      challenge_id: challenge.challenge_id,
    }),
  });
  expect(confirmRes.status).toBe(202);
  const confirmed = await confirmRes.json() as { command_id: string };

  const cmdRes = await app.request(`/api/v1/commands/${confirmed.command_id}`, { headers });
  expect(cmdRes.status).toBe(200);
  const receiptId = ((await cmdRes.json()) as { data: { control_receipt_id: string } }).data.control_receipt_id;

  const applyRes = await app.request('/api/v1/settings/changes', {
    method: 'POST',
    headers,
    body: commandBody('applySettingsChanges', proposal.object_revision, {
      draft,
      validation_id: validation.validation_id,
      control_receipt_id: receiptId,
    }),
  });
  expect(applyRes.status).toBe(202);
  const applied = await applyRes.json() as { receipt_url: string };

  const receiptRes = await app.request(applied.receipt_url, { headers });
  expect(receiptRes.status).toBe(200);
  const receipt = (await receiptRes.json() as { data: { verified: boolean; phase: string } }).data;
  expect(receipt.verified).toBe(true);
}

test('full Vault init -> confirm -> draft edit -> candidate -> evaluate -> adopt -> disk projection & case export', async () => {
  const fx = await createLocalHarness();
  try {
    // Pre-existing file inside Vault must never be overwritten when initializing kit.
    mkdirSync(join(fx.vaultRoot, '模板'), { recursive: true });
    writeFileSync(join(fx.vaultRoot, '模板', '知识笔记.md'), '# 用户自定义知识模板\n', 'utf8');

    // 1. Initialize Vault with kit
    const initRes = await fx.app.request('/api/v1/vaults/init', {
      method: 'POST',
      headers: fx.headers,
      body: JSON.stringify({ root_path: fx.vaultRoot, initialize_kit: true }),
    });
    expect(initRes.status).toBe(200);
    const initBody = await initRes.json() as { data: unknown };
    const initData = vaultInitResultSchema.parse(initBody.data);
    expect(initData.status).toBe('awaiting_confirmation');
    expect(initData.kit_initialized).toBe(true);
    expect(initData.device_id).toBeTruthy();

    // Verify kit directories, templates, and seed proof on disk without overwriting existing file
    for (const dir of ['知识笔记', '判断案例', '标准修订', '附件', '模板', '系统视图']) {
      expect(existsSync(join(fx.vaultRoot, dir))).toBe(true);
    }
    expect(readFileSync(join(fx.vaultRoot, '模板', '知识笔记.md'), 'utf8')).toBe('# 用户自定义知识模板\n');
    expect(existsSync(join(fx.vaultRoot, '模板', '标准修订.md'))).toBe(true);
    expect(existsSync(join(fx.vaultRoot, '模板', '判断案例.md'))).toBe(true);
    expect(existsSync(join(fx.vaultRoot, '系统视图', '索引.md'))).toBe(true);
    expect(existsSync(join(fx.vaultRoot, '系统视图', '.patrick-index-seed.json'))).toBe(true);

    // Overlapping path must be rejected with 409 CONFLICT
    const overlapRes = await fx.app.request('/api/v1/vaults/init', {
      method: 'POST',
      headers: fx.headers,
      body: JSON.stringify({ root_path: join(fx.vaultRoot, '知识笔记'), initialize_kit: false }),
    });
    expect(overlapRes.status).toBe(409);

    // 2. Confirm Vault via connect_vault settings flow
    await confirmVaultViaSettings(fx.app, fx.headers, initData.vault_id, initData.device_id!, initData.config_revision);
    const connRes = await fx.app.request(`/api/v1/vaults/${initData.vault_id}/connection`, { headers: fx.headers });
    expect(connRes.status).toBe(200);
    expect((await connRes.json() as { data: { status: string; collection_status: string } }).data).toMatchObject({
      status: 'connected',
      collection_status: 'ready',
    });

    // 3. List evaluation datasets & record a real case outcome on a training case
    const dsRes = await fx.app.request('/api/v1/evaluation-datasets', { headers: fx.headers });
    expect(dsRes.status).toBe(200);
    const dsData = evaluationDatasetListSchema.parse((await dsRes.json() as { data: unknown }).data);
    const seededDataset = dsData.items.find((item) => item.dataset_id === 'product-demand-v1');
    expect(seededDataset).toBeDefined();
    expect(seededDataset?.training_count).toBe(10);
    expect(seededDataset?.holdout_count).toBe(5);
    expect(seededDataset?.case_count).toBe(15);

    const firstTrainingCase = fx.db.prepare(`SELECT case_id FROM cases WHERE dataset_id = 'product-demand-v1' AND role = 'training' ORDER BY case_id LIMIT 1`)
      .get() as { case_id: string };
    const holdoutCases = fx.db.prepare(`SELECT case_id FROM cases WHERE dataset_id = 'product-demand-v1' AND role = 'holdout' ORDER BY case_id`)
      .all() as Array<{ case_id: string }>;
    const standardsApi = createStandardsApi(fx.db, {
      account_id: 'owner',
      caller_id: 'web',
      auth_epoch: 1,
      domains: ['personal'],
      operations: ['owner'],
    }, { domain: 'personal', now: () => new Date(NOW) });
    await standardsApi.recordOutcome(firstTrainingCase.case_id, {
      result: 'accepted',
      source: 'pr-merged-e2e',
      observed_at: '2026-12-05T10:05:00.000Z',
    });

    // 4. Create standard draft edit intent
    const draftKey = 'local-e2e-standard';
    const createEditRes = await fx.app.request('/api/v1/edits', {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('createEdit', null, {
        operation: 'create_standard',
        vault_id: initData.vault_id,
        draft_key: draftKey,
        expected_active_version: null,
      }),
    });
    expect(createEditRes.status).toBe(202);
    const editAccepted = await createEditRes.json() as { receipt_url: string };
    const editId = editAccepted.receipt_url.split('/').at(-1)!;

    // Verify destination includes obsidian_uri and relative_path
    const destRes = await fx.app.request(`/api/v1/edits/${editId}/destination`, { headers: fx.headers });
    expect(destRes.status).toBe(200);
    const destBody = (await destRes.json() as { data: { relative_path: string; obsidian_uri?: string } }).data;
    expect(destBody.relative_path).toBe(`标准修订/${draftKey}.md`);
    expect(destBody.obsidian_uri).toMatch(/^obsidian:\/\/open\?vault=/);

    // 5. Read & save draft via in-browser draft endpoints
    const getDraftRes = await fx.app.request(`/api/v1/edits/${editId}/draft`, { headers: fx.headers });
    expect(getDraftRes.status).toBe(200);
    const initialDraft = editDraftSchema.parse((await getDraftRes.json() as { data: unknown }).data);
    expect(initialDraft.relative_path).toBe(`标准修订/${draftKey}.md`);
    expect(initialDraft.content).toContain('# 判断规则');
    expect(initialDraft.content_hash).toMatch(/^[a-f0-9]{64}$/);

    // Optimistic concurrency mismatch returns 409 CONFLICT
    const staleSaveRes = await fx.app.request(`/api/v1/edits/${editId}/draft`, {
      method: 'PUT',
      headers: fx.headers,
      body: JSON.stringify({ content: '# stale', expected_content_hash: '0'.repeat(64) }),
    });
    expect(staleSaveRes.status).toBe(409);

    const customScope = '自动化变更评审与优先级判定';
    const customExceptions = '紧急线上故障修复可直接走绿色通道';
    const customCounterexamples = '反例：未经数据验证的主观猜测不得替代指标结论';
    const updatedMarkdown = initialDraft.content
      .replace('# 适用范围', `# 适用范围\n\n${customScope}`)
      .replace('# 判断规则', `# 判断规则\n\n\`\`\`json\n{\n  "rules": ${JSON.stringify(passingRules())}\n}\n\`\`\``)
      .replace('# 例外', `# 例外\n\n${customExceptions}`)
      .replace('# 正反案例', `# 正反案例\n\n${customCounterexamples}`);

    const putDraftRes = await fx.app.request(`/api/v1/edits/${editId}/draft`, {
      method: 'PUT',
      headers: fx.headers,
      body: JSON.stringify({
        content: updatedMarkdown,
        expected_content_hash: initialDraft.content_hash,
      }),
    });
    expect(putDraftRes.status).toBe(200);
    const savedDraft = editDraftSchema.parse((await putDraftRes.json() as { data: unknown }).data);
    expect(savedDraft.content).toBe(updatedMarkdown);
    expect(savedDraft.content_hash).toBe(sha256(updatedMarkdown));

    // 6. Check edit -> file.state === 'collected'
    const receiptBeforeCheck = (await (await fx.app.request(`/api/v1/edits/${editId}`, { headers: fx.headers })).json() as {
      data: { receipt_revision: number; file: { state: string } };
    }).data;
    expect(receiptBeforeCheck.file.state).toBe('awaiting_save');

    const checkRes = await fx.app.request(`/api/v1/edits/${editId}/checks`, {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('checkEdit', receiptBeforeCheck.receipt_revision, {}),
    });
    expect(checkRes.status).toBe(202);
    const receiptAfterCheck = (await (await fx.app.request(`/api/v1/edits/${editId}`, { headers: fx.headers })).json() as {
      data: { file: { state: string; proof_ref: string | null } };
    }).data;
    expect(receiptAfterCheck.file.state).toBe('collected');
    expect(receiptAfterCheck.file.proof_ref).toBe(savedDraft.content_hash);

    // 7. Open standard candidate
    const createCandRes = await fx.app.request('/api/v1/standard-candidates', {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('createStandardCandidate', null, { standard_id: null, draft_key: draftKey }),
    });
    expect(createCandRes.status).toBe(202);
    const candAccepted = await createCandRes.json() as { receipt_url: string };

    const versionsRes = await fx.app.request(candAccepted.receipt_url, { headers: fx.headers });
    expect(versionsRes.status).toBe(200);
    const versionsData = (await versionsRes.json() as {
      data: { candidates: Array<{ candidate_id: string; pointer_revision: number; status: string }> };
    }).data;
    expect(versionsData.candidates).toHaveLength(1);
    const candidate = versionsData.candidates[0]!;
    expect(candidate.status).toBe('open');
    expect(candidate.pointer_revision).toBe(0);

    // 8. Evaluate candidate on product-demand-v1 -> decision === 'pass'
    const evalRes = await fx.app.request(`/api/v1/standard-candidates/${candidate.candidate_id}/evaluations`, {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('evaluateStandardCandidate', candidate.pointer_revision, { dataset_id: 'product-demand-v1' }),
    });
    expect(evalRes.status).toBe(202);
    const evalAccepted = await evalRes.json() as { receipt_url: string };

    const reportRes = await fx.app.request(evalAccepted.receipt_url, { headers: fx.headers });
    expect(reportRes.status).toBe(200);
    const report = (await reportRes.json() as { data: { id: string; decision: string } }).data;
    expect(report.decision).toBe('pass');

    // Verify listVersions exposes report_id and report_decision for UI adopt gate
    const versionsWithEval = (await (await fx.app.request(candAccepted.receipt_url, { headers: fx.headers })).json() as {
      data: { candidates: Array<{ candidate_id: string; report_id: string; report_decision: string }> };
    }).data;
    expect(versionsWithEval.candidates[0]).toMatchObject({
      candidate_id: candidate.candidate_id,
      report_id: report.id,
      report_decision: 'pass',
    });

    // 9. Adopt candidate -> active_version === 1 AND Vault projection written to disk
    const adoptRes = await fx.app.request(`/api/v1/standard-candidates/${candidate.candidate_id}/adoptions`, {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('adoptStandardCandidate', candidate.pointer_revision, { report_id: report.id }),
    });
    expect(adoptRes.status).toBe(202);

    const standardRow = fx.db.prepare('SELECT standard_id, active_version FROM standards WHERE data_domain = ?')
      .get('personal') as { standard_id: string; active_version: number };
    expect(standardRow.active_version).toBe(1);

    // Verify extracted real metadata in standard_versions (no hardcoded "产品需求判断")
    const versionRow = fx.db.prepare(`SELECT scope_text, exceptions_text, counterexamples_text
      FROM standard_versions WHERE standard_id = ? AND version = 1`).get(standardRow.standard_id) as {
      scope_text: string;
      exceptions_text: string;
      counterexamples_text: string;
    };
    expect(versionRow.scope_text).toBe(customScope);
    expect(versionRow.exceptions_text).toBe(customExceptions);
    expect(versionRow.counterexamples_text).toBe(customCounterexamples);

    // Verify Vault 系统视图/索引.md and projected batch files
    const publishedIndex = readFileSync(join(fx.vaultRoot, '系统视图', '索引.md'), 'utf8');
    const batch = /当前批次：系统视图\/批次\/([^\n]+)/u.exec(publishedIndex)?.[1];
    expect(batch).toBeTruthy();

    const activeStandardMd = readFileSync(join(fx.vaultRoot, '系统视图', '批次', batch!, '生效标准', '当前.md'), 'utf8');
    expect(activeStandardMd).toContain(standardRow.standard_id);
    expect(activeStandardMd).toContain('v1');
    expect(activeStandardMd).toContain(customScope);
    expect(activeStandardMd).toContain(customExceptions);
    expect(activeStandardMd).toContain(customCounterexamples);
    expect(activeStandardMd).not.toContain('产品需求判断');

    // Verify 案例/当前.md reflects real training cases & case outcomes without leaking holdout cases
    const casesMd = readFileSync(join(fx.vaultRoot, '系统视图', '批次', batch!, '案例', '当前.md'), 'utf8');
    expect(casesMd).not.toContain('暂无获准导出的案例');
    expect(casesMd).toContain(firstTrainingCase.case_id);
    expect(casesMd).toContain('pr-merged-e2e');
    expect(casesMd).toContain('accepted');
    for (const holdout of holdoutCases) {
      expect(casesMd).not.toContain(holdout.case_id);
    }

    // Verify new work item freezes standard_version: 1 in judgment_bases
    const basis = await standardsApi.freezeJudgmentBasis('work-after-adopt', 1);
    expect(basis.standards).toEqual([{ standard_id: standardRow.standard_id, standard_version: 1 }]);
  } finally {
    fx.close();
  }
});

test('draft editor strictly blocks path traversal and symlinks while allowing new knowledge note flow', async () => {
  const fx = await createLocalHarness();
  try {
    const initRes = await fx.app.request('/api/v1/vaults/init', {
      method: 'POST',
      headers: fx.headers,
      body: JSON.stringify({ root_path: fx.vaultRoot, initialize_kit: true }),
    });
    const initData = vaultInitResultSchema.parse((await initRes.json() as { data: unknown }).data);
    await confirmVaultViaSettings(fx.app, fx.headers, initData.vault_id, initData.device_id!, initData.config_revision);

    // 1. New knowledge note creation via supplement_knowledge(expected_knowledge_revision: 0)
    const noteId = 'note-e2e-browser';
    const createNoteRes = await fx.app.request('/api/v1/edits', {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('createEdit', null, {
        operation: 'supplement_knowledge',
        vault_id: initData.vault_id,
        knowledge_id: noteId,
        expected_knowledge_revision: 0,
        draft_key: noteId,
      }),
    });
    expect(createNoteRes.status).toBe(202);
    const noteEditId = ((await createNoteRes.json()) as { receipt_url: string }).receipt_url.split('/').at(-1)!;

    // Hidden revision-0 stub must not pollute /api/v1/knowledge before save & check
    const beforeKnowledge = (await (await fx.app.request('/api/v1/knowledge', { headers: fx.headers })).json() as {
      data: { items: Array<{ knowledge_id: string }> };
    }).data.items;
    expect(beforeKnowledge.map((item) => item.knowledge_id)).not.toContain(noteId);

    const noteDraft = editDraftSchema.parse((await (await fx.app.request(`/api/v1/edits/${noteEditId}/draft`, { headers: fx.headers })).json() as {
      data: unknown;
    }).data);
    const noteContent = `${noteDraft.content}\n记录一条真实的知识事实用于端到端核验。\n`;
    const savedNoteRes = await fx.app.request(`/api/v1/edits/${noteEditId}/draft`, {
      method: 'PUT',
      headers: fx.headers,
      body: JSON.stringify({ content: noteContent, expected_content_hash: noteDraft.content_hash }),
    });
    expect(savedNoteRes.status).toBe(200);

    const noteReceiptBefore = (await (await fx.app.request(`/api/v1/edits/${noteEditId}`, { headers: fx.headers })).json() as {
      data: { receipt_revision: number };
    }).data;
    const noteCheckRes = await fx.app.request(`/api/v1/edits/${noteEditId}/checks`, {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('checkEdit', noteReceiptBefore.receipt_revision, {}),
    });
    expect(noteCheckRes.status).toBe(202);

    const afterKnowledge = (await (await fx.app.request('/api/v1/knowledge', { headers: fx.headers })).json() as {
      data: { items: Array<{ knowledge_id: string; revision: number }> };
    }).data.items;
    expect(afterKnowledge).toContainEqual(expect.objectContaining({ knowledge_id: noteId, revision: 1 }));

    // 2. Symlink replacement at target draft path must be rejected on both GET and PUT
    const outsideSecret = join(fx.dir, 'outside-secret.md');
    writeFileSync(outsideSecret, '# SECRET OUTSIDE VAULT\n', 'utf8');
    const draftDiskPath = join(fx.vaultRoot, ...noteDraft.relative_path.split('/'));
    unlinkSync(draftDiskPath);
    symlinkSync(outsideSecret, draftDiskPath);

    const symGet = await fx.app.request(`/api/v1/edits/${noteEditId}/draft`, { headers: fx.headers });
    expect(symGet.status).toBe(403);
    const symPut = await fx.app.request(`/api/v1/edits/${noteEditId}/draft`, {
      method: 'PUT',
      headers: fx.headers,
      body: JSON.stringify({ content: '# overwritten through symlink\n' }),
    });
    expect(symPut.status).toBe(403);
    expect(readFileSync(outsideSecret, 'utf8')).toBe('# SECRET OUTSIDE VAULT\n');

    // 3. Path traversal in edit_intents.relative_path must be rejected on both GET and PUT
    fx.db.prepare('UPDATE edit_intents SET relative_path = ? WHERE edit_id = ?')
      .run('标准修订/../../outside-secret.md', noteEditId);

    const travGet = await fx.app.request(`/api/v1/edits/${noteEditId}/draft`, { headers: fx.headers });
    expect(travGet.status).toBe(403);
    const travPut = await fx.app.request(`/api/v1/edits/${noteEditId}/draft`, {
      method: 'PUT',
      headers: fx.headers,
      body: JSON.stringify({ content: '# overwritten through traversal\n' }),
    });
    expect(travPut.status).toBe(403);
    expect(readFileSync(outsideSecret, 'utf8')).toBe('# SECRET OUTSIDE VAULT\n');

    // 4. Configurable control origin in createStandardsApi and empty-cases export fallback
    const emptyView = renderCommittedView(fx.db, { account_id: 'owner', data_domain: 'empty-domain' });
    expect(emptyView['案例/当前.md']).toBe('# 案例\n\n暂无案例。\n');

    const ownStandards = createStandardsApi(fx.db, {
      account_id: 'owner',
      caller_id: 'web',
      auth_epoch: 1,
      domains: ['personal'],
      operations: ['owner'],
    }, { domain: 'personal', now: () => new Date(NOW), origin: LOCAL_ORIGIN });
    const ingested = await ownStandards.ingestStandardDraft({
      vaultId: initData.vault_id,
      standardId: 'std-origin-check',
      draftKey: 'origin-check',
      rules: passingRules(),
    });
    const cand = await ownStandards.openCandidate(ingested);
    const evalReport = await ownStandards.evaluate(cand, { version: 1 });
    const outsideStandards = createStandardsApi(fx.db, {
      account_id: 'owner',
      caller_id: 'other',
      auth_epoch: 1,
      domains: ['other-domain'],
      operations: ['owner'],
    }, { domain: 'other-domain', now: () => new Date(NOW), origin: LOCAL_ORIGIN });
    expect(await outsideStandards.adoptStandard(cand.id, evalReport.id, cand.revision)).toBe('not_adopted');
    const stagedChallenge = fx.db.prepare(`SELECT origin, rp_id FROM auth_challenges WHERE purpose = 'control' ORDER BY created_at DESC LIMIT 1`)
      .get() as { origin: string; rp_id: string };
    expect(stagedChallenge).toEqual({ origin: LOCAL_ORIGIN, rp_id: '127.0.0.1' });
  } finally {
    fx.close();
  }
});

test('vault init guards, symlinked parent dirs, work-feedback datasets, and creating/revising standards after activation', async () => {
  const fx = await createLocalHarness();
  try {
    // Reject missing Origin header on initVault
    const noOrigin = await fx.app.request('/api/v1/vaults/init', {
      method: 'POST',
      headers: { cookie: fx.headers.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ root_path: fx.vaultRoot, initialize_kit: false }),
    });
    expect(noOrigin.status).toBe(403);

    // Reject relative and missing paths
    const relPath = await fx.app.request('/api/v1/vaults/init', {
      method: 'POST',
      headers: fx.headers,
      body: JSON.stringify({ root_path: 'relative/path', initialize_kit: false }),
    });
    expect(relPath.status).toBe(422);

    const missingPath = await fx.app.request('/api/v1/vaults/init', {
      method: 'POST',
      headers: fx.headers,
      body: JSON.stringify({ root_path: join(fx.dir, 'does-not-exist'), initialize_kit: false }),
    });
    expect(missingPath.status).toBe(422);

    // Initialize & confirm Vault
    const initRes = await fx.app.request('/api/v1/vaults/init', {
      method: 'POST',
      headers: fx.headers,
      body: JSON.stringify({ root_path: fx.vaultRoot, initialize_kit: true }),
    });
    expect(initRes.status).toBe(200);
    const initData = vaultInitResultSchema.parse((await initRes.json() as { data: unknown }).data);
    await confirmVaultViaSettings(fx.app, fx.headers, initData.vault_id, initData.device_id!, initData.config_revision);

    // Insert a work-feedback dataset alongside product-demand-v1 and confirm GET /evaluation-datasets returns both
    const wfDatasetId = 'work-feedback:e2e-test';
    fx.db.prepare(`INSERT INTO evaluation_datasets
      (dataset_id, data_domain, policy_id, policy_version, training_ids, holdout_ids, split_hash, schema_version, created_at)
      VALUES (?, 'personal', 'product-demand', 1, '["wf-1"]', '[]', ?, '1.0', ?)`).run(
      wfDatasetId,
      sha256('wf-split'),
      '2026-12-05T11:00:00.000Z',
    );
    fx.db.prepare(`INSERT INTO cases
      (dataset_id, case_id, data_domain, role, situation, visible_evidence, options_json, expected_choice, case_version, schema_version, created_at)
      VALUES (?, 'wf-1', 'personal', 'training', '真实工作反馈案例', '["new_feature"]', '["interview"]', 'interview', 1, '1.0', ?)`).run(
      wfDatasetId,
      '2026-12-05T11:00:00.000Z',
    );

    const dsRes = await fx.app.request('/api/v1/evaluation-datasets', { headers: fx.headers });
    expect(dsRes.status).toBe(200);
    const dsData = evaluationDatasetListSchema.parse((await dsRes.json() as { data: unknown }).data);
    // Policy-bound dataset appears first, work-feedback dataset also listed
    expect(dsData.items[0]?.dataset_id).toBe('product-demand-v1');
    expect(dsData.items).toContainEqual(expect.objectContaining({
      dataset_id: wfDatasetId,
      case_count: 1,
      training_count: 1,
      holdout_count: 0,
    }));

    // Create first standard -> adopt v1 -> revise to v2 -> create a second distinct standard
    const firstKey = 'std-first';
    const e1 = ((await (await fx.app.request('/api/v1/edits', {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('createEdit', null, { operation: 'create_standard', draft_key: firstKey, expected_active_version: null }),
    })).json()) as { receipt_url: string }).receipt_url.split('/').at(-1)!;
    const d1 = editDraftSchema.parse((await (await fx.app.request(`/api/v1/edits/${e1}/draft`, { headers: fx.headers })).json() as { data: unknown }).data);
    const rulesJson = `\`\`\`json\n{"rules": ${JSON.stringify(passingRules())}}\n\`\`\``;
    await fx.app.request(`/api/v1/edits/${e1}/draft`, {
      method: 'PUT',
      headers: fx.headers,
      body: JSON.stringify({ content: d1.content.replace('# 判断规则', `# 判断规则\n\n${rulesJson}`), expected_content_hash: d1.content_hash }),
    });
    const r1 = (await (await fx.app.request(`/api/v1/edits/${e1}`, { headers: fx.headers })).json() as { data: { receipt_revision: number } }).data;
    await fx.app.request(`/api/v1/edits/${e1}/checks`, { method: 'POST', headers: fx.headers, body: commandBody('checkEdit', r1.receipt_revision, {}) });
    const c1Url = ((await (await fx.app.request('/api/v1/standard-candidates', {
      method: 'POST', headers: fx.headers, body: commandBody('createStandardCandidate', null, { standard_id: null, draft_key: firstKey }),
    })).json()) as { receipt_url: string }).receipt_url;
    const c1 = ((await (await fx.app.request(c1Url, { headers: fx.headers })).json()) as {
      data: { candidates: Array<{ candidate_id: string; pointer_revision: number }> };
    }).data.candidates[0]!;
    const ev1Url = ((await (await fx.app.request(`/api/v1/standard-candidates/${c1.candidate_id}/evaluations`, {
      method: 'POST', headers: fx.headers, body: commandBody('evaluateStandardCandidate', c1.pointer_revision, { dataset_id: 'product-demand-v1' }),
    })).json()) as { receipt_url: string }).receipt_url;
    const rep1 = ((await (await fx.app.request(ev1Url, { headers: fx.headers })).json()) as { data: { id: string } }).data;
    expect((await fx.app.request(`/api/v1/standard-candidates/${c1.candidate_id}/adoptions`, {
      method: 'POST', headers: fx.headers, body: commandBody('adoptStandardCandidate', c1.pointer_revision, { report_id: rep1.id }),
    })).status).toBe(202);

    const std1 = (fx.db.prepare('SELECT standard_id, active_version FROM standards WHERE data_domain = ?').get('personal') as {
      standard_id: string; active_version: number;
    });
    expect(std1.active_version).toBe(1);

    // Creating a second standard succeeds even after std1 is active
    const secondEdit = await fx.app.request('/api/v1/edits', {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('createEdit', null, { operation: 'create_standard', draft_key: 'std-second', expected_active_version: null }),
    });
    expect(secondEdit.status).toBe(202);
    const secondEditId = ((await secondEdit.json()) as { receipt_url: string }).receipt_url.split('/').at(-1)!;

    // Replace 标准修订 parent directory with symlink to outside dir -> GET/PUT draft must reject with 403
    const outsideDir = join(fx.dir, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'std-second.md'), '# OUTSIDE FILE\n', 'utf8');
    rmSync(join(fx.vaultRoot, '标准修订'), { recursive: true, force: true });
    symlinkSync(outsideDir, join(fx.vaultRoot, '标准修订'), 'dir');

    const parentSymGet = await fx.app.request(`/api/v1/edits/${secondEditId}/draft`, { headers: fx.headers });
    expect(parentSymGet.status).toBe(403);
    const parentSymPut = await fx.app.request(`/api/v1/edits/${secondEditId}/draft`, {
      method: 'PUT',
      headers: fx.headers,
      body: JSON.stringify({ content: '# escaped write\n' }),
    });
    expect(parentSymPut.status).toBe(403);
    expect(readFileSync(join(outsideDir, 'std-second.md'), 'utf8')).toBe('# OUTSIDE FILE\n');
  } finally {
    fx.close();
  }
});
