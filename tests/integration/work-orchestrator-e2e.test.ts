import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { canonicalPayload, type Json } from '../../packages/contracts/src/envelope.js';
import { createDelegationApi, type AdmissionPrincipal } from '../../packages/domain/src/delegation.js';
import { createStandardsApi } from '../../packages/domain/src/standards.js';
import { createDeliveryRequest, sealDeliveryMarkdown, type DeliveryArtifact } from '../../packages/executor/src/delivery-artifact.js';
import { ledgerPath } from '../../packages/executor/src/ledger.js';
import { createLocalHubPort, encodeHubAnswer } from '../../packages/integrations/autoloop/answers.js';
import { dispatchContinuationEvents } from '../../packages/integrations/autoloop/continuation-events.js';
import { createManualNativeWorkWorker } from '../../packages/integrations/autoloop/native-work-runtime.js';
import { buildWorkspace } from '../../packages/integrations/publisher/build.js';
import { dispatchSourceWork } from '../../packages/integrations/sources/work-dispatch.js';
import { appendDomainEvent, createBlobStore, openDatabase, withImmediateTransaction } from '../../packages/storage/src/index.js';
import { createApp } from '../../apps/service/src/app.js';
import { issueCallerSession, ORIGIN } from '../../apps/service/src/auth.js';
import { createAnswerGate } from '../../packages/domain/src/answer-gate.js';
import { createCredentialStore } from '../../packages/host/src/credentials.js';
import { ensureLocalBootstrap } from '../../apps/service/src/local-bootstrap.js';
import { startLocalHub, type LocalHubHandle } from '../../apps/service/src/local-hub-launcher.js';
import { createLocalWorkOrchestrator } from '../../apps/service/src/work-orchestrator.js';

const DOMAIN = 'personal';
const ACCOUNT = 'owner';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockOpenAi(
  handler: (body: Record<string, unknown>, res: ServerResponse, callIndex: number) => void,
): Promise<{ baseUrl: string; calls: Record<string, unknown>[] }> {
  const calls: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      calls.push(body);
      handler(body, res, calls.length);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('mock openai failed to listen');
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, calls };
}

function writeCodexWorkStub(dir: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, 'codex');
  const script = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.165.0\\n');
  process.exit(0);
}
(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const prompt = Buffer.concat(chunks).toString('utf8');
  let answer;
  const revMatch = prompt.match(/Source revision:\\s*(rev_[A-Za-z0-9_-]+)/);
  if (revMatch) {
    const rev = revMatch[1];
    answer = '# Codex Delivery Plan\\n\\nSource revision: ' + rev + '\\n\\n## Steps\\n1. Apply migration.\\n2. Run rollback smoke check.\\n';
  } else {
    answer = JSON.stringify({
      decision_needed: true,
      title: 'CLI Review: Rollout Spec',
      summary: 'Evaluated via local Codex CLI with active standards.',
      recommendation: 'Proceed with Option A to prepare the PR plan.',
      basis_summary: 'Matches std-rollout v1.',
      options: [
        {
          option_id: 'A',
          label: 'Approve and prepare PR plan',
          action: 'publish_pr',
          basis: 'Spec includes rollback criteria',
          pros: ['Fast delivery'],
          cons: ['Requires review'],
          risk: 'Low',
          disposition: 'proceed',
          next_action: 'publish_pr',
        },
        {
          option_id: 'B',
          label: 'Collect extra security proof',
          action: 'collect_evidence',
          basis: 'Needs extra checklist',
          pros: ['Higher assurance'],
          cons: ['Extra round'],
          risk: 'None',
          disposition: 'proceed',
          next_action: 'collect:sec-check',
          collection_id: 'sec-check',
          expected_material: 'material:sec-check',
        },
      ],
    });
  }
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-e2e-1' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: answer } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 80, cached_input_tokens: 0 } }) + '\\n');
  process.exit(0);
})().catch((err) => {
  process.stderr.write(String(err) + '\\n');
  process.exit(2);
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function createE2eEnvironment(options: { mandateLevel?: 'L1' | 'L2' } = {}) {
  const root = makeTemp('patrick-orch-e2e-');
  const dbPath = join(root, 'patrick.sqlite');
  const localAnswersPath = join(root, 'local-answers.sqlite');
  const credentialDirectory = join(root, 'credentials');
  const db = openDatabase(dbPath);
  const blobs = createBlobStore(join(root, 'blobs'));
  const answerHub = createLocalHubPort(localAnswersPath);
  const artifactsRoot = join(root, 'artifacts');
  const ledgerRoot = join(root, 'ledger');
  let clockMs = Date.parse('2026-12-01T10:00:00.000Z');
  const now = () => new Date(clockMs);
  const advance = (ms = 1000) => { clockMs += ms; };
  const credentials = createCredentialStore(credentialDirectory, now);

  cleanups.push(() => {
    answerHub.close();
    db.close();
  });

  await ensureLocalBootstrap(db, { accountId: ACCOUNT, domain: DOMAIN, now });

  // Optionally upgrade starter mandate to L2 for auto-proceed test
  if (options.mandateLevel === 'L2') {
    const ownerPrincipal: AdmissionPrincipal = {
      account_id: ACCOUNT,
      caller_id: 'web',
      auth_epoch: 1,
      domains: [DOMAIN],
      operations: ['owner'],
    };
    const delegation = createDelegationApi(db, ownerPrincipal, { domain: DOMAIN, now });
    db.prepare('DELETE FROM mandates WHERE account_id = ? AND data_domain = ?').run(ACCOUNT, DOMAIN);
    await delegation.openMandate({
      mandate_id: 'mandate-l2-auto',
      type_id: 'default-work',
      actions: ['judge', 'collect', 'publish_pr'],
      resources: ['*'],
      effects: ['publish_pr'],
      domains: [DOMAIN],
      risk: 'low',
      level: 'L2',
      budget_micros: 50_000_000,
      expires_at: '2027-03-01T00:00:00.000Z',
    });
  }

  const stamped = now().toISOString();
  // Seed an active standard and domain knowledge
  db.prepare(`INSERT INTO standards (
    standard_id, account_id, data_domain, active_version, revision, schema_version, created_at, updated_at
  ) VALUES ('std-rollout', ?, ?, 1, 1, '1.0', ?, ?)`).run(ACCOUNT, DOMAIN, stamped, stamped);
  db.prepare(`INSERT INTO standard_versions (
    standard_id, version, data_domain, scope_text, rules_json, exceptions_text, counterexamples_text,
    source_text, status, schema_version, created_at
  ) VALUES ('std-rollout', 1, ?, 'Release specs', '["Must include rollback plan"]', 'none', 'none', 'std', 'active', '1.0', ?)`)
    .run(DOMAIN, stamped);
  db.prepare(`INSERT INTO knowledge_records (
    knowledge_id, canonical_id, account_id, data_domain, revision, status, title, body, schema_version, created_at, updated_at
  ) VALUES ('K-rollout', 'K-rollout', ?, ?, 1, 'available', 'Rollout Playbook', 'Always verify rollback steps.', '1.0', ?, ?)`)
    .run(ACCOUNT, DOMAIN, stamped, stamped);

  // Seed source config + trigger rule + admitted source change + outbox('source-work')
  const sourceText = '# Feature X Rollout\n\nAdd blue-green deployment switch with instant rollback.\n';
  const sourceBytes = Buffer.from(sourceText, 'utf8');
  const sourceSha = await blobs.putBlob(sourceBytes);
  const revisionId = 'rev_feature_x_001';
  const workEventId = `work:${revisionId}`;

  withImmediateTransaction(db, () => {
    db.prepare('INSERT INTO blobs (sha256, byte_length, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(sourceSha, sourceBytes.byteLength, stamped);
    db.prepare(`INSERT INTO source_configs (
      source_id, account_id, data_domain, connector_type, normalized_target, physical_root, scope_json, excludes_json,
      credential_ref, frequency, history, has_trigger_rule, enabled, status, config_revision, schema_version, created_at, updated_at
    ) VALUES ('src-dir-1', ?, ?, 'directory', '/tmp/specs', '/tmp/specs', '{}', '[]', NULL, 'poll', 'none', 1, 1, 'enabled', 1, '1.0', ?, ?)`)
      .run(ACCOUNT, DOMAIN, stamped, stamped);
    db.prepare(`INSERT INTO source_trigger_rules (
      source_id, account_id, data_domain, mandate_type_id, config_revision, schema_version, created_at, updated_at
    ) VALUES ('src-dir-1', ?, ?, 'default-work', 1, '1.0', ?, ?)`).run(ACCOUNT, DOMAIN, stamped, stamped);
    db.prepare(`INSERT INTO source_objects (source_id, object_id, locator, trust_class, tombstone, observed_seq)
      VALUES ('src-dir-1', 'obj-feature-x', 'specs/feature-x.md', 'untrusted', 0, 1)`).run();
    db.prepare(`INSERT INTO source_revisions (
      source_id, object_id, observed_seq, revision_id, content_hash, trust_class, tombstone, account_id, data_domain, schema_version, created_at
    ) VALUES ('src-dir-1', 'obj-feature-x', 1, ?, ?, 'untrusted', 0, ?, ?, '1.0', ?)`)
      .run(revisionId, sourceSha, ACCOUNT, DOMAIN, stamped);
    appendDomainEvent(db, {
      eventId: workEventId,
      aggregateId: 'obj-feature-x',
      aggregateVersion: 1,
      accountId: ACCOUNT,
      dataDomain: DOMAIN,
      payload: {
        sourceId: 'src-dir-1',
        objectId: 'obj-feature-x',
        revisionId,
        observed_seq: 1,
        admitted: true,
        config_revision: 1,
      },
      destination: 'source-work',
    });
  });

  // Start a real pinned Autoloop Hub
  const hub: LocalHubHandle = await startLocalHub({ dataDir: join(root, 'hub-data') });
  cleanups.push(() => hub.close());

  // Make sure judgment policy exists for freezeJudgmentBasis
  await createStandardsApi(db, {
    account_id: ACCOUNT,
    caller_id: 'web',
    auth_epoch: 1,
    domains: [DOMAIN],
    operations: ['owner'],
  }, { domain: DOMAIN, now }).seedProductDataset().catch(() => {});

  return {
    root,
    dbPath,
    localAnswersPath,
    credentialDirectory,
    credentials,
    db,
    blobs,
    answerHub,
    hub,
    artifactsRoot,
    ledgerRoot,
    now,
    advance,
    sourceBytes,
    sourceSha,
    revisionId,
  };
}

function verifySealedPlanArtifact(input: {
  artifactsRoot: string;
  ledgerRoot: string;
  workId: string;
  generation: number;
  attemptId: string;
  grantId: string;
  basisHash: string;
  evidenceWatermark: number;
  sourceRevision: string;
  sourceSha: string;
  sourceBytes: Uint8Array;
}) {
  const workspace = buildWorkspace(input.artifactsRoot, {
    workId: input.workId,
    generation: input.generation,
    attemptId: input.attemptId,
  });
  const planFile = join(workspace, 'plan.md');
  expect(existsSync(planFile)).toBe(true);
  const markdown = readFileSync(planFile, 'utf8');
  expect(markdown).toContain(`Source revision: ${input.sourceRevision}`);

  const terminalFile = ledgerPath(input.ledgerRoot, 'terminal', input.attemptId);
  const claimFile = ledgerPath(input.ledgerRoot, 'execution_claim', input.attemptId);
  expect(existsSync(terminalFile)).toBe(true);
  expect(existsSync(claimFile)).toBe(true);

  const terminal = JSON.parse(readFileSync(terminalFile, 'utf8')) as {
    origin: string;
    classification: string;
    exit_code: number;
    attempt_id: string;
    execution_binding: string;
    delivery_artifact: DeliveryArtifact;
  };
  const claim = JSON.parse(readFileSync(claimFile, 'utf8')) as {
    binding: string;
    attempt_id: string;
    grant_id: string;
    request_sha256: string;
  };
  expect(terminal.origin).toBe('wrapper');
  expect(terminal.classification).toBe('agent_completed');
  expect(terminal.exit_code).toBe(0);
  expect(terminal.execution_binding).toBe(claim.binding);
  expect(claim.grant_id).toBe(input.grantId);

  const expectedRequest = createDeliveryRequest(input.sourceBytes, {
    source_revision: input.sourceRevision,
    source_sha256: input.sourceSha,
  });
  expect(claim.request_sha256).toBe(expectedRequest.sha256);

  const expectedSeal = sealDeliveryMarkdown(markdown, {
    source_revision: input.sourceRevision,
    source_sha256: input.sourceSha,
    work_id: input.workId,
    generation: input.generation,
    attempt_id: input.attemptId,
    basis_hash: input.basisHash,
    evidence_watermark: input.evidenceWatermark,
  }, expectedRequest.sha256);
  expect(canonicalPayload(terminal.delivery_artifact as unknown as Json))
    .toBe(canonicalPayload(expectedSeal.artifact as unknown as Json));
}

describe('WorkOrchestrator end-to-end with real SQLite + real pinned Autoloop Hub', () => {
  test('completes work.requested -> judge -> question_context + AnswerGate -> direct publish_pr -> sealed plan.md via http-llm', async () => {
    const env = await createE2eEnvironment();
    const openai = await startMockOpenAi((body, res, callIndex) => {
      const messages = body.messages as Array<{ role: string; content: string | null }>;
      const allText = messages.map((m) => m.content ?? '').join('\n');
      res.writeHead(200, { 'content-type': 'application/json' });
      // Turn 1 of judge: call patrick-standards read-only tool
      if (callIndex === 1) {
        res.end(JSON.stringify({
          id: 'chat-judge-tool',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [{
                id: 'tc-std-1',
                type: 'function',
                function: { name: 'patrick-standards', arguments: JSON.stringify({ domain: DOMAIN }) },
              }],
            },
          }],
          usage: { prompt_tokens: 90, completion_tokens: 20 },
        }));
        return;
      }
      // Turn 2 of judge: return structured judgment JSON
      if (callIndex === 2) {
        res.end(JSON.stringify({
          id: 'chat-judge-final',
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                decision_needed: true,
                title: 'Feature X Blue-Green Rollout',
                summary: 'The spec proposes a **blue-green deployment switch** with instant rollback.',
                recommendation: 'Choose Option A to draft the rollout PR directly.',
                basis_summary: 'Aligned with std-rollout v1 (rollback plan required).',
                options: [
                  {
                    option_id: 'A',
                    label: 'Draft rollout PR directly',
                    action: 'publish_pr',
                    basis: 'Rollback criteria are already specified.',
                    pros: ['Fast delivery'],
                    cons: ['Needs reviewer check'],
                    risk: 'Low',
                    disposition: 'proceed',
                    next_action: 'publish_pr',
                  },
                  {
                    option_id: 'B',
                    label: 'Collect extra security review first',
                    action: 'collect_evidence',
                    basis: 'Adds extra verification round.',
                    pros: ['Extra assurance'],
                    cons: ['Longer lead time'],
                    risk: 'None',
                    disposition: 'proceed',
                    next_action: 'collect:sec-review',
                    collection_id: 'sec-review',
                    expected_material: 'material:sec-review',
                  },
                ],
              }),
            },
          }],
          usage: { prompt_tokens: 180, completion_tokens: 120 },
        }));
        return;
      }
      // Delivery phase: return Markdown delivery plan with Source revision line
      expect(allText).toContain(`Source revision: ${env.revisionId}`);
      res.end(JSON.stringify({
        id: 'chat-delivery-1',
        choices: [{
          finish_reason: 'stop',
          message: {
            content: `# Feature X Blue-Green Plan\n\nSource revision: ${env.revisionId}\n\n## Plan\n- Enable blue-green traffic switch.\n- Verify instant rollback trigger.\n`,
          },
        }],
        usage: { prompt_tokens: 150, completion_tokens: 60 },
      }));
    });

    const orchestrator = createLocalWorkOrchestrator({
      db: env.db,
      now: env.now,
      hub: env.hub.nativeWorkClient,
      answerHub: env.answerHub,
      blobs: env.blobs,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
      artifactsRoot: env.artifactsRoot,
      ledgerRoot: env.ledgerRoot,
      backend: {
        kind: 'http-llm',
        config: {
          protocol: 'openai-chat',
          baseUrl: openai.baseUrl,
          model: 'gpt-4o-mini',
          apiKey: 'sk-e2e-direct',
        },
      },
    });
    const worker = createManualNativeWorkWorker(env.db, env.now, orchestrator);

    // 1. Dispatch source change -> creates work + posts work.requested to real Hub
    await dispatchSourceWork(env.db, env.hub.client, { now: env.now });
    const workRef = env.db.prepare('SELECT work_id, generation FROM work_refs WHERE source_revision = ?')
      .get(env.revisionId) as { work_id: string; generation: number };
    expect(workRef).toBeDefined();

    // 2. Worker claims work.requested and runs AI Judgment phase
    await worker.tick();
    expect(worker.errors).toEqual([]);

    const binding = env.db.prepare('SELECT * FROM question_bindings WHERE work_id = ? AND generation = ?')
      .get(workRef.work_id, workRef.generation) as {
      question_id: string;
      question_version: number;
      proposal_revision: number;
      options_hash: string;
      status: string;
    };
    expect(binding).toBeDefined();
    expect(binding.status).toBe('open');

    // Verify judge attempt was cleanly closed & judge grant revoked
    const afterJudge = env.db.prepare('SELECT awaiting_answer, attempt_closed, process_tree_stopped, effects_reconciled FROM work_generations WHERE work_id = ? AND generation = ?')
      .get(workRef.work_id, workRef.generation);
    expect(afterJudge).toEqual({
      awaiting_answer: 1,
      attempt_closed: 1,
      process_tree_stopped: 1,
      effects_reconciled: 1,
    });
    const openGrantsAfterJudge = env.db.prepare(`SELECT COUNT(*) AS n FROM execution_grants
      WHERE work_id = ? AND generation = ? AND revoked_at IS NULL`).get(workRef.work_id, workRef.generation) as { n: number };
    expect(openGrantsAfterJudge.n).toBe(0);

    // 3. Verify GET /api/v1/questions/:id returns enriched question_context fields!
    const app = createApp({
      databasePath: env.dbPath,
      localAnswersPath: env.localAnswersPath,
      credentialDirectory: env.credentialDirectory,
      now: env.now,
      localControlTrust: true,
    });
    const session = issueCallerSession(env.db, {
      accountId: ACCOUNT,
      callerId: 'web',
      domain: DOMAIN,
      permissions: ['owner'],
    }, env.now, env.credentials);
    const qRes = await app.request(`/api/v1/questions/${binding.question_id}`, {
      headers: { authorization: session.authorization, origin: ORIGIN },
    });
    expect(qRes.status).toBe(200);
    const qJson = await qRes.json() as { data: Record<string, unknown> };
    expect(qJson.data).toMatchObject({
      question_id: binding.question_id,
      title: 'Feature X Blue-Green Rollout',
      summary: 'The spec proposes a **blue-green deployment switch** with instant rollback.',
      recommendation: 'Choose Option A to draft the rollout PR directly.',
      basis_summary: 'Aligned with std-rollout v1 (rollback plan required).',
      source_locator: 'specs/feature-x.md',
    });

    // 4. Owner answers Option A (direct publish_pr) via AnswerGate
    env.advance();
    const ownerPrincipal: AdmissionPrincipal = {
      account_id: ACCOUNT,
      caller_id: 'web',
      auth_epoch: 1,
      domains: [DOMAIN],
      operations: ['owner', 'questions.answer'],
    };
    const gate = createAnswerGate(env.db, { domain: DOMAIN, now: env.now, hub: env.answerHub, encode: encodeHubAnswer });
    const payload = {
      work_id: workRef.work_id,
      generation: workRef.generation,
      question_id: binding.question_id,
      question_version: binding.question_version,
      proposal_revision: binding.proposal_revision,
      options_hash: binding.options_hash,
      answer: { kind: 'option' as const, option_id: 'A' },
    };
    const receipt = await gate.submitAnswer(ownerPrincipal, {
      client_request_id: 'req-direct-a',
      expected_revision: binding.proposal_revision,
      payload_hash: sha256(canonicalPayload(payload as unknown as Json)),
      entry: 'web',
      payload,
    });
    expect(receipt.validity).toBe('verified');
    expect(receipt.disposition).toBe('proceed');

    // 5. Dispatch answer.verified to real pinned Hub & run worker tick -> direct delivery!
    env.advance();
    await dispatchContinuationEvents(env.db, env.hub.client, {
      now: env.now,
      signal: new AbortController().signal,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
    });
    await worker.tick();
    expect(worker.errors).toEqual([]);

    // 6. Verify delivery grant is open (attempt_closed=0) for M3 PrDeliveryService and plan.md is sealed!
    const deliveryWork = env.db.prepare(`SELECT phase, next_action, evidence_ready, attempt_closed, current_attempt_id
      FROM work_generations WHERE work_id = ? AND generation = ?`).get(workRef.work_id, workRef.generation) as {
      phase: string;
      next_action: string;
      evidence_ready: number;
      attempt_closed: number;
      current_attempt_id: string;
    };
    expect(deliveryWork).toMatchObject({
      phase: 'delivery',
      next_action: 'publish_pr',
      evidence_ready: 1,
      attempt_closed: 0,
    });
    const deliveryGrant = env.db.prepare(`SELECT grant_id, basis_hash, attempt_id, allowed_effects_json, revoked_at
      FROM execution_grants WHERE work_id = ? AND generation = ? AND phase = 'delivery' AND revoked_at IS NULL`)
      .get(workRef.work_id, workRef.generation) as {
      grant_id: string;
      basis_hash: string;
      attempt_id: string;
      allowed_effects_json: string;
      revoked_at: string | null;
    };
    expect(deliveryGrant).toBeDefined();
    expect(JSON.parse(deliveryGrant.allowed_effects_json)).toEqual(['publish_pr']);

    verifySealedPlanArtifact({
      artifactsRoot: env.artifactsRoot,
      ledgerRoot: env.ledgerRoot,
      workId: workRef.work_id,
      generation: workRef.generation,
      attemptId: deliveryGrant.attempt_id,
      grantId: deliveryGrant.grant_id,
      basisHash: deliveryGrant.basis_hash,
      evidenceWatermark: 0,
      sourceRevision: env.revisionId,
      sourceSha: env.sourceSha,
      sourceBytes: env.sourceBytes,
    });
  }, 30_000);

  test('completes collect:* evidence path -> evidence.ready -> sealed plan.md via http-llm', async () => {
    const env = await createE2eEnvironment();
    const openai = await startMockOpenAi((_body, res, callIndex) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (callIndex === 1) {
        res.end(JSON.stringify({
          id: 'chat-col-judge',
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                decision_needed: true,
                title: 'Collect Evidence First?',
                summary: 'Option B triggers bounded evidence collection before PR planning.',
                recommendation: 'Choose Option B to verify security checklist.',
                basis_summary: 'std-rollout v1',
                options: [
                  {
                    option_id: 'A',
                    label: 'Direct PR',
                    action: 'publish_pr',
                    disposition: 'proceed',
                    next_action: 'publish_pr',
                  },
                  {
                    option_id: 'B',
                    label: 'Collect security checklist',
                    action: 'collect_evidence',
                    disposition: 'proceed',
                    next_action: 'collect:sec-check',
                    collection_id: 'sec-check',
                    expected_material: 'material:sec-check',
                  },
                ],
              }),
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 80 },
        }));
        return;
      }
      if (callIndex === 2) {
        res.end(JSON.stringify({
          id: 'chat-col-gather',
          choices: [{
            finish_reason: 'stop',
            message: { content: '## Collected Evidence\nSecurity rollback checklist verified against Rollout Playbook.' },
          }],
          usage: { prompt_tokens: 90, completion_tokens: 40 },
        }));
        return;
      }
      res.end(JSON.stringify({
        id: 'chat-col-plan',
        choices: [{
          finish_reason: 'stop',
          message: {
            content: `# Verified Rollout Plan\n\nSource revision: ${env.revisionId}\n\n- Security checklist confirmed.\n`,
          },
        }],
        usage: { prompt_tokens: 120, completion_tokens: 50 },
      }));
    });

    const orchestrator = createLocalWorkOrchestrator({
      db: env.db,
      now: env.now,
      hub: env.hub.nativeWorkClient,
      answerHub: env.answerHub,
      blobs: env.blobs,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
      artifactsRoot: env.artifactsRoot,
      ledgerRoot: env.ledgerRoot,
      backend: {
        kind: 'http-llm',
        config: {
          protocol: 'openai-chat',
          baseUrl: openai.baseUrl,
          model: 'gpt-4o-mini',
          apiKey: 'sk-e2e-collect',
        },
      },
    });
    const worker = createManualNativeWorkWorker(env.db, env.now, orchestrator);

    await dispatchSourceWork(env.db, env.hub.client, { now: env.now });
    const workRef = env.db.prepare('SELECT work_id, generation FROM work_refs WHERE source_revision = ?')
      .get(env.revisionId) as { work_id: string; generation: number };

    // 1. Judgment
    await worker.tick();
    expect(worker.errors).toEqual([]);
    const binding = env.db.prepare('SELECT * FROM question_bindings WHERE work_id = ? AND generation = ?')
      .get(workRef.work_id, workRef.generation) as {
      question_id: string;
      question_version: number;
      proposal_revision: number;
      options_hash: string;
    };

    // 2. Owner chooses Option B (collect:sec-check)
    env.advance();
    const ownerPrincipal: AdmissionPrincipal = {
      account_id: ACCOUNT,
      caller_id: 'web',
      auth_epoch: 1,
      domains: [DOMAIN],
      operations: ['owner', 'questions.answer'],
    };
    const gate = createAnswerGate(env.db, { domain: DOMAIN, now: env.now, hub: env.answerHub, encode: encodeHubAnswer });
    const payload = {
      work_id: workRef.work_id,
      generation: workRef.generation,
      question_id: binding.question_id,
      question_version: binding.question_version,
      proposal_revision: binding.proposal_revision,
      options_hash: binding.options_hash,
      answer: { kind: 'option' as const, option_id: 'B' },
    };
    const receipt = await gate.submitAnswer(ownerPrincipal, {
      client_request_id: 'req-collect-b',
      expected_revision: binding.proposal_revision,
      payload_hash: sha256(canonicalPayload(payload as unknown as Json)),
      entry: 'web',
      payload,
    });
    expect(receipt.validity).toBe('verified');

    // Stage must be waiting_evidence
    const stageAfterAnswer = env.db.prepare('SELECT stage FROM work_stages WHERE work_id = ? AND generation = ?')
      .get(workRef.work_id, workRef.generation) as { stage: string };
    expect(stageAfterAnswer.stage).toBe('waiting_evidence');

    // 3. Continuation 1 (answer.verified -> collect:sec-check)
    env.advance();
    await dispatchContinuationEvents(env.db, env.hub.client, {
      now: env.now,
      signal: new AbortController().signal,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
    });
    await worker.tick();
    expect(worker.errors).toEqual([]);

    const stageAfterCollect = env.db.prepare('SELECT stage FROM work_stages WHERE work_id = ? AND generation = ?')
      .get(workRef.work_id, workRef.generation) as { stage: string };
    expect(stageAfterCollect.stage).toBe('evidence_ready');

    // 4. Continuation 2 (evidence.ready -> publish_pr delivery)
    env.advance();
    await dispatchContinuationEvents(env.db, env.hub.client, {
      now: env.now,
      signal: new AbortController().signal,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
    });
    await worker.tick();
    expect(worker.errors).toEqual([]);

    const deliveryGrant = env.db.prepare(`SELECT grant_id, basis_hash, attempt_id
      FROM execution_grants WHERE work_id = ? AND generation = ? AND phase = 'delivery' AND revoked_at IS NULL`)
      .get(workRef.work_id, workRef.generation) as {
      grant_id: string;
      basis_hash: string;
      attempt_id: string;
    };
    expect(deliveryGrant).toBeDefined();
    verifySealedPlanArtifact({
      artifactsRoot: env.artifactsRoot,
      ledgerRoot: env.ledgerRoot,
      workId: workRef.work_id,
      generation: workRef.generation,
      attemptId: deliveryGrant.attempt_id,
      grantId: deliveryGrant.grant_id,
      basisHash: deliveryGrant.basis_hash,
      evidenceWatermark: 0,
      sourceRevision: env.revisionId,
      sourceSha: env.sourceSha,
      sourceBytes: env.sourceBytes,
    });
  }, 30_000);

  test('completes full work loop using local stub codex CLI backend', async () => {
    const env = await createE2eEnvironment();
    const codexBin = writeCodexWorkStub(env.root);

    const orchestrator = createLocalWorkOrchestrator({
      db: env.db,
      now: env.now,
      hub: env.hub.nativeWorkClient,
      answerHub: env.answerHub,
      blobs: env.blobs,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
      artifactsRoot: env.artifactsRoot,
      ledgerRoot: env.ledgerRoot,
      backend: {
        kind: 'local-cli',
        backend: 'codex',
        authMode: 'reuse-local-auth',
        executorOptions: {
          commands: { codex: codexBin },
          tempRoot: join(env.root, 'cli-tmp'),
        },
      },
    });
    const worker = createManualNativeWorkWorker(env.db, env.now, orchestrator);

    await dispatchSourceWork(env.db, env.hub.client, { now: env.now });
    const workRef = env.db.prepare('SELECT work_id, generation FROM work_refs WHERE source_revision = ?')
      .get(env.revisionId) as { work_id: string; generation: number };

    // 1. Judgment via stub codex CLI
    await worker.tick();
    expect(worker.errors).toEqual([]);
    const binding = env.db.prepare('SELECT * FROM question_bindings WHERE work_id = ? AND generation = ?')
      .get(workRef.work_id, workRef.generation) as {
      question_id: string;
      question_version: number;
      proposal_revision: number;
      options_hash: string;
    };
    const context = env.db.prepare('SELECT title, source_locator FROM question_context WHERE question_id = ? AND question_version = ?')
      .get(binding.question_id, binding.question_version) as { title: string; source_locator: string };
    expect(context).toEqual({
      title: 'CLI Review: Rollout Spec',
      source_locator: 'specs/feature-x.md',
    });

    // 2. Owner picks Option A (publish_pr) -> continuation -> delivery via stub codex CLI
    env.advance();
    const ownerPrincipal: AdmissionPrincipal = {
      account_id: ACCOUNT,
      caller_id: 'web',
      auth_epoch: 1,
      domains: [DOMAIN],
      operations: ['owner', 'questions.answer'],
    };
    const gate = createAnswerGate(env.db, { domain: DOMAIN, now: env.now, hub: env.answerHub, encode: encodeHubAnswer });
    const payload = {
      work_id: workRef.work_id,
      generation: workRef.generation,
      question_id: binding.question_id,
      question_version: binding.question_version,
      proposal_revision: binding.proposal_revision,
      options_hash: binding.options_hash,
      answer: { kind: 'option' as const, option_id: 'A' },
    };
    const receipt = await gate.submitAnswer(ownerPrincipal, {
      client_request_id: 'req-cli-a',
      expected_revision: binding.proposal_revision,
      payload_hash: sha256(canonicalPayload(payload as unknown as Json)),
      entry: 'web',
      payload,
    });
    expect(receipt.validity).toBe('verified');

    env.advance();
    await dispatchContinuationEvents(env.db, env.hub.client, {
      now: env.now,
      signal: new AbortController().signal,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
    });
    await worker.tick();
    expect(worker.errors).toEqual([]);

    const deliveryGrant = env.db.prepare(`SELECT grant_id, basis_hash, attempt_id
      FROM execution_grants WHERE work_id = ? AND generation = ? AND phase = 'delivery' AND revoked_at IS NULL`)
      .get(workRef.work_id, workRef.generation) as {
      grant_id: string;
      basis_hash: string;
      attempt_id: string;
    };
    expect(deliveryGrant).toBeDefined();
    verifySealedPlanArtifact({
      artifactsRoot: env.artifactsRoot,
      ledgerRoot: env.ledgerRoot,
      workId: workRef.work_id,
      generation: workRef.generation,
      attemptId: deliveryGrant.attempt_id,
      grantId: deliveryGrant.grant_id,
      basisHash: deliveryGrant.basis_hash,
      evidenceWatermark: 0,
      sourceRevision: env.revisionId,
      sourceSha: env.sourceSha,
      sourceBytes: env.sourceBytes,
    });
  }, 30_000);

  test('auto-advances L2 mandate when decision_needed is false and emits decision.committed + sealed plan.md', async () => {
    const env = await createE2eEnvironment({ mandateLevel: 'L2' });
    const openai = await startMockOpenAi((_body, res, callIndex) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (callIndex === 1) {
        res.end(JSON.stringify({
          id: 'chat-l2-judge',
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                decision_needed: false,
                title: 'Auto-approved Rollout',
                summary: 'Fully satisfies std-rollout v1 under L2 delegation.',
                recommendation: 'Proceed directly to delivery.',
                basis_summary: 'std-rollout v1',
                options: [],
              }),
            },
          }],
          usage: { prompt_tokens: 80, completion_tokens: 40 },
        }));
        return;
      }
      res.end(JSON.stringify({
        id: 'chat-l2-plan',
        choices: [{
          finish_reason: 'stop',
          message: {
            content: `# Auto Delivery Plan\n\nSource revision: ${env.revisionId}\n\n- Auto-prepared under L2.\n`,
          },
        }],
        usage: { prompt_tokens: 90, completion_tokens: 40 },
      }));
    });

    const orchestrator = createLocalWorkOrchestrator({
      db: env.db,
      now: env.now,
      hub: env.hub.nativeWorkClient,
      answerHub: env.answerHub,
      blobs: env.blobs,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
      artifactsRoot: env.artifactsRoot,
      ledgerRoot: env.ledgerRoot,
      backend: {
        kind: 'http-llm',
        config: {
          protocol: 'openai-chat',
          baseUrl: openai.baseUrl,
          model: 'gpt-4o-mini',
          apiKey: 'sk-e2e-l2',
        },
      },
    });
    const worker = createManualNativeWorkWorker(env.db, env.now, orchestrator);

    await dispatchSourceWork(env.db, env.hub.client, { now: env.now });
    const workRef = env.db.prepare('SELECT work_id, generation FROM work_refs WHERE source_revision = ?')
      .get(env.revisionId) as { work_id: string; generation: number };

    await worker.tick();
    expect(worker.errors).toEqual([]);

    // No question bound; decision.committed event recorded; delivery plan sealed!
    const qCount = env.db.prepare('SELECT COUNT(*) AS n FROM question_bindings WHERE work_id = ?')
      .get(workRef.work_id) as { n: number };
    expect(qCount.n).toBe(0);

    const committed = env.db.prepare(`SELECT event_id, payload FROM domain_events
      WHERE aggregate_id = ? AND json_extract(payload, '$.type') = 'decision.committed'`).get(workRef.work_id) as {
      event_id: string;
      payload: string;
    } | undefined;
    expect(committed).toBeDefined();

    const deliveryGrant = env.db.prepare(`SELECT grant_id, basis_hash, attempt_id
      FROM execution_grants WHERE work_id = ? AND generation = ? AND phase = 'delivery' AND revoked_at IS NULL`)
      .get(workRef.work_id, workRef.generation) as {
      grant_id: string;
      basis_hash: string;
      attempt_id: string;
    };
    expect(deliveryGrant).toBeDefined();
    verifySealedPlanArtifact({
      artifactsRoot: env.artifactsRoot,
      ledgerRoot: env.ledgerRoot,
      workId: workRef.work_id,
      generation: workRef.generation,
      attemptId: deliveryGrant.attempt_id,
      grantId: deliveryGrant.grant_id,
      basisHash: deliveryGrant.basis_hash,
      evidenceWatermark: 0,
      sourceRevision: env.revisionId,
      sourceSha: env.sourceSha,
      sourceBytes: env.sourceBytes,
    });
  }, 30_000);
});
