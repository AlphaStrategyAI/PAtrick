import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createBudgetApi } from '../../packages/domain/src/budget.js';
import { createDelegationApi, type AdmissionPrincipal } from '../../packages/domain/src/delegation.js';
import { installGrokProfile } from '../../packages/executor/src/backends/grok.js';
import { HTTP_LLM_ROUTE_PROOF } from '../../packages/executor/src/backends/http-llm.js';
import {
  createLocalDirectExecutor,
  detectLocalCli,
  envWithManagedToolsPath,
  LOCAL_CLI_INSTALL_GUIDES,
} from '../../packages/executor/src/backends/local-cli.js';
import { processTreeStopped } from '../../packages/executor/src/process-tree.js';
import { probeLocalExecutorReadiness } from '../../packages/executor/src/readiness.js';
import type { BackendId } from '../../packages/executor/src/types.js';
import { createBlobStore } from '../../packages/storage/src/blob-store.js';
import { openDatabase } from '../../packages/storage/src/database.js';

const cleanups: Array<() => Promise<void> | void> = [];
const DESKTOP_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter);

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes an executable Node stub CLI that speaks real MCP to the installed bundle. */
function writeCliStub(binDir: string, backend: BackendId, version: string, command: string = backend): string {
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, command);
  const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const backend = ${JSON.stringify(backend)};
const version = ${JSON.stringify(version)};
const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write(version + '\\n');
  process.exit(0);
}

const homeVar = backend === 'codex' ? 'CODEX_HOME' : backend === 'grok' ? 'GROK_HOME' : 'DSH_HOME';
const home = process.env[homeVar] || '';
const configPath = backend === 'dsh'
  ? path.join(home, 'profiles', 'headless', 'cordis.patch.yml')
  : path.join(home, 'config.toml');
const configText = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';

const authFile = backend === 'dsh' ? '.credentials.yaml' : 'auth.json';
const authPresent = fs.existsSync(path.join(home, authFile));
const mcpMatch = configText.match(/"([^"]*mcp-server\\.ts)"/);
const urlMatch = configText.match(/PATRICK_HARNESS_RPC_URL\\s*[:=]\\s*"([^"]+)"/);
const tokenMatch = configText.match(/PATRICK_HARNESS_RPC_TOKEN\\s*[:=]\\s*"([^"]+)"/);
const extMatch = configText.match(/PATRICK_HARNESS_EXTENDED_TOOLS\\s*[:=]\\s*"([^"]+)"/);

async function readStdin() {
  if (backend === 'grok') {
    const idx = args.indexOf('--prompt-file');
    if (idx >= 0 && args[idx + 1] && fs.existsSync(args[idx + 1])) {
      return fs.readFileSync(args[idx + 1], 'utf8');
    }
    return '';
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function exerciseMcp(serverPath, rpcUrl, rpcToken, extendedFlag) {
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PATRICK_HARNESS_RPC_URL: rpcUrl,
      PATRICK_HARNESS_RPC_TOKEN: rpcToken,
      ...(extendedFlag ? { PATRICK_HARNESS_EXTENDED_TOOLS: extendedFlag } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let seq = 0;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx = buf.indexOf('\\n');
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      idx = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      const cb = pending.get(msg.id);
      if (cb) {
        pending.delete(msg.id);
        cb(msg);
      }
    }
  });
  const call = (method, params) => new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
  });
  try {
    await call('initialize', { protocolVersion: '2025-06-18' });
    const listed = await call('tools/list');
    const std = await call('tools/call', { name: 'patrick-standards', arguments: { domain: 'personal' } });
    const kb = await call('tools/call', { name: 'patrick-knowledge', arguments: { domain: 'personal', query: 'checklist' } });
    const work = await call('tools/call', { name: 'patrick-work-context', arguments: { workId: 'W-000000000002' } });
    const forbidden = await call('tools/call', { name: 'patrick-standards', arguments: { domain: 'company' } });
    return {
      tools: (listed.result?.tools || []).map((t) => t.name).sort(),
      standardsCount: JSON.parse(std.result?.content?.[0]?.text || '{}').standards?.length ?? 0,
      knowledgeCount: JSON.parse(kb.result?.content?.[0]?.text || '{}').items?.length ?? 0,
      untrusted: JSON.parse(work.result?.content?.[0]?.text || '{}').untrusted_data === true,
      forbiddenError: forbidden.result?.isError === true,
    };
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));
  }
}

(async () => {
  const prompt = await readStdin();
  let mcpSummary = null;
  if (mcpMatch && urlMatch && tokenMatch) {
    mcpSummary = await exerciseMcp(mcpMatch[1], urlMatch[1], tokenMatch[1], extMatch ? extMatch[1] : undefined);
  }
  const report = JSON.stringify({
    backend,
    home,
    authPresent,
    hasRoute: /patrick-route|api_backend/.test(configText),
    hasDshModel: configText.includes('"model":"native-fixture-model"') && configText.includes('http://127.0.0.1:43210/v1'),
    hasDshCredentialStore: configText.includes('- id: credentials\\n  disabled: false'),
    hasUnrelatedDshConfig: configText.includes('unrelated-fixture-config'),
    tokenPresent: Boolean(process.env.PATRICK_MODEL_TOKEN),
    promptLength: prompt.length,
    mcpSummary,
  });

  if (backend === 'codex') {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-sess-1' }) + '\\n');
    await new Promise((r) => setTimeout(r, 15));
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: report } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10000, output_tokens: 2000, cached_input_tokens: 0 } }) + '\\n');
  } else if (backend === 'grok') {
    process.stdout.write(JSON.stringify({
      text: report,
      stopReason: 'end_turn',
      sessionId: 'grok-sess-1',
      usage: { input_tokens: 8000, output_tokens: 1000, cache_read_input_tokens: 0 },
    }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'dsh-sess-1' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'status', phase: 'step_end', usage: { inputTokens: 6000, outputTokens: 1500, cacheReadTokens: 0 } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'final', sessionId: 'dsh-sess-1', text: report, reason: { kind: 'completed' } }) + '\\n');
  }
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

/** Writes a stub CLI that spawns a lingering grandchild process holding stdout open. */
function writeHangingCliStub(dir: string, pidFile: string): string {
  const binDir = join(dir, 'hang-bin');
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, 'codex');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  // Use a shell stub so VM startup does not consume the execution timeout.
  const grandchild = `trap '' TERM
printf '%s' "$$" > "$1"
printf '%s\\n' '{"type":"thread.started","thread_id":"hang-thread"}'
while :; do sleep 1; done`;
  const script = `#!/bin/sh
if [ "$1" = '--version' ]; then
  printf 'codex-cli 0.99.0\\n'
  exit 0
fi
/bin/sh -c ${quote(grandchild)} grandchild ${quote(pidFile)} &
wait
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function createWorkFixture(attemptId = 'attempt-cli-1') {
  const dir = tempDir('patrick-local-cli-db-');
  const db = openDatabase(join(dir, 'patrick.sqlite'));
  const blobs = createBlobStore(join(dir, 'blobs'));
  cleanups.push(() => { db.close(); });

  const nowIso = '2026-12-01T12:00:00.000Z';
  const now = () => new Date(nowIso);
  const domain = 'personal';
  db.prepare('INSERT INTO accounts VALUES (?,?,?,?)').run('owner', 1, 1, nowIso);
  db.prepare(`INSERT INTO standards (
    standard_id, account_id, data_domain, active_version, revision, schema_version, created_at, updated_at
  ) VALUES ('std-local', 'owner', ?, 1, 1, '1.0', ?, ?)`).run(domain, nowIso, nowIso);
  db.prepare(`INSERT INTO standard_versions (
    standard_id, version, data_domain, scope_text, rules_json, exceptions_text, counterexamples_text,
    source_text, status, schema_version, created_at
  ) VALUES ('std-local', 1, ?, 'CLI scope', '["be grounded"]', 'none', 'none', 'src', 'active', '1.0', ?)`)
    .run(domain, nowIso);
  db.prepare(`INSERT INTO knowledge_records (
    knowledge_id, canonical_id, account_id, data_domain, revision, status, title, body, schema_version, created_at, updated_at
  ) VALUES ('K-local', 'K-local', 'owner', ?, 1, 'available', 'Local checklist', 'Verify tests.', '1.0', ?, ?)`)
    .run(domain, nowIso, nowIso);

  const sourceBytes = Buffer.from('# Local Task\nReview the rollout checklist.\n', 'utf8');
  const sha = await blobs.putBlob(sourceBytes);
  db.prepare('INSERT INTO blobs (sha256, byte_length, created_at) VALUES (?, ?, ?)').run(sha, sourceBytes.byteLength, nowIso);
  db.prepare(`INSERT INTO source_configs (
    source_id, account_id, data_domain, connector_type, normalized_target, physical_root, scope_json, excludes_json,
    credential_ref, frequency, history, has_trigger_rule, enabled, status, config_revision, schema_version, created_at, updated_at
  ) VALUES ('src-local', 'owner', ?, 'directory', '/tmp/local-dir', '/tmp/local-dir', '{}', '[]', NULL, 'poll', 'none', 1, 1, 'enabled', 1, '1.0', ?, ?)`)
    .run(domain, nowIso, nowIso);
  db.prepare(`INSERT INTO source_objects (source_id, object_id, locator, trust_class, tombstone, observed_seq)
    VALUES ('src-local', 'obj-local', 'rollout.md', 'untrusted', 0, 1)`).run();
  db.prepare(`INSERT INTO source_revisions (
    source_id, object_id, observed_seq, revision_id, content_hash, trust_class, tombstone, account_id, data_domain, schema_version, created_at
  ) VALUES ('src-local', 'obj-local', 1, 'rev_local_1', ?, 'untrusted', 0, 'owner', ?, '1.0', ?)`).run(sha, domain, nowIso);
  db.prepare(`INSERT INTO work_refs (
    work_id, account_id, data_domain, source_id, object_id, root_event_id, cause_event_id, source_revision,
    hub_lane, completion_condition, delivery_ref, generation, revision, schema_version, created_at, updated_at
  ) VALUES ('W-000000000002', 'owner', ?, 'src-local', 'obj-local', 'evt-local', 'evt-local', 'rev_local_1', 'default', 'plan', NULL, 1, 1, '1.0', ?, ?)`)
    .run(domain, nowIso, nowIso);

  const principal: AdmissionPrincipal = {
    account_id: 'owner',
    caller_id: 'web',
    auth_epoch: 1,
    domains: [domain],
    operations: ['owner', 'work.control', 'delegations.read'],
  };
  const delegation = createDelegationApi(db, principal, { now, domain });
  const budget = createBudgetApi(db, principal, { now });
  await delegation.registerMandateType({
    type_id: 'type-local',
    actions: ['judge', 'collect', 'publish_pr'],
    resources: ['work'],
    effects: ['publish_pr'],
    domains: [domain],
    risk: 'low',
    level: 'L1',
    budget_micros: 10_000,
    config_version: 1,
  });
  const mandate = await delegation.openMandate({
    mandate_id: 'mandate-local',
    type_id: 'type-local',
    actions: ['judge', 'collect', 'publish_pr'],
    resources: ['work'],
    effects: ['publish_pr'],
    domains: [domain],
    risk: 'low',
    level: 'L1',
    budget_micros: 10_000,
    expires_at: '2027-01-01T00:00:00.000Z',
  });
  await delegation.setCapability({
    profile_id: 'cap-local',
    level: 'L2',
    actions: ['judge', 'collect', 'publish_pr'],
    report_id: 'rep-local',
    report_version: 1,
    config_version: 1,
  });
  await delegation.ensureJudgmentPolicy();
  await delegation.openWork({
    work_id: 'W-000000000002',
    generation: 1,
    mandate_id: mandate.mandate_id,
    phase: 'judgment',
    next_action: 'judge',
    budget_micros: 10_000,
  });
  const grant = await delegation.authorizeAction({
    work_id: 'W-000000000002',
    generation: 1,
    attempt_id: attemptId,
    phase: 'judgment',
    next_action: 'judge',
    allowed_effects: [],
    expires_at: '2026-12-02T00:00:00.000Z',
  });

  return {
    dir,
    db,
    blobs,
    now,
    domain,
    principal,
    budget,
    grant,
    ledgerDir: join(dir, 'ledger'),
  };
}

describe('LocalDirectExecutor and CLI harness integration', () => {
  test('installGrokProfile installs a pinned harness bundle into GROK_HOME/bundle instead of referencing source tree', () => {
    const home = tempDir('patrick-grok-profile-');
    installGrokProfile(home, null, { url: 'http://127.0.0.1:12345/rpc', token: 'tok-grok' }, { extendedTools: true });
    const config = readFileSync(join(home, 'config.toml'), 'utf8');
    const expectedServer = join(home, 'bundle', 'mcp-server.ts');
    expect(existsSync(expectedServer)).toBe(true);
    expect(existsSync(join(home, 'bundle', 'manifest.json'))).toBe(true);
    expect(config).toContain(JSON.stringify(expectedServer));
    expect(config).toContain('PATRICK_HARNESS_EXTENDED_TOOLS = "1"');
    expect(config).not.toContain('../../harness/mcp-server.ts');
  });

  test('detects installed stub CLI versions, returns clear install guides when missing, and wires probeLocalExecutorReadiness', async () => {
    const dir = tempDir('patrick-cli-detect-');
    const binDir = join(dir, 'CLI tools');
    const codexBin = writeCliStub(binDir, 'codex', 'codex-cli 0.165.0');
    const grokBin = writeCliStub(binDir, 'grok', 'grok 1.4.0');
    const dshBin = writeCliStub(binDir, 'dsh', '0.2.2-rc.2');

    const executor = createLocalDirectExecutor({
      commands: { codex: codexBin, grok: grokBin, dsh: dshBin },
    });
    const detected = await executor.detectAll();
    expect(detected.map((d) => ({ backend: d.backend, installed: d.installed, version: d.version }))).toEqual([
      { backend: 'codex', installed: true, version: 'codex-cli 0.165.0' },
      { backend: 'grok', installed: true, version: 'grok 1.4.0' },
      { backend: 'dsh', installed: true, version: '0.2.2-rc.2' },
    ]);

    const missing = await detectLocalCli('codex', {
      command: join(binDir, 'does not exist'),
      env: { HOME: dir, PATH: binDir },
    });
    expect(missing.installed).toBe(false);
    expect(missing.version).toBeNull();
    expect(missing.installGuide).toBe(LOCAL_CLI_INSTALL_GUIDES.codex);

    const readiness = await probeLocalExecutorReadiness({
      env: { PATH: '' },
      commands: {
        codex: codexBin,
        grok: join(dir, 'missing-grok'),
        dsh: dshBin,
      },
    });
    expect(readiness.find((r) => r.backend === 'codex')).toMatchObject({
      status: 'verified',
      version: 'codex-cli 0.165.0',
      reason: null,
    });
    expect(readiness.find((r) => r.backend === 'grok')).toMatchObject({
      status: 'blocked',
      version: null,
    });
    expect(readiness.find((r) => r.backend === 'grok')?.nextStep).toContain('Install Grok CLI');
    expect(readiness.find((r) => r.backend === 'dsh')).toMatchObject({
      status: 'verified',
      version: '0.2.2-rc.2',
    });
  });

  test.skipIf(process.platform === 'win32')('keeps inherited PATH entries and the managed bin ahead of native fallbacks', async () => {
    const home = tempDir('patrick-cli-path-');
    const dataDir = join(home, 'custom data');
    const managedBin = join(dataDir, 'tools', 'node_modules', '.bin');
    const localBin = join(home, '.local', 'bin');
    const inheritedPaths = [join(home, 'first bin'), join(home, 'second bin')] as const;
    const env = { HOME: home, PATH: inheritedPaths.join(delimiter), PATRICK_DATA_DIR: dataDir };
    const command = 'patrick-test-managed-cli';
    writeCliStub(managedBin, 'codex', 'codex-cli 2.0.0', command);
    writeCliStub(localBin, 'codex', 'codex-cli 3.0.0', command);

    const augmented = envWithManagedToolsPath(env);
    const paths = augmented.PATH?.split(delimiter);
    expect(paths?.slice(0, 3)).toEqual([...inheritedPaths, managedBin]);
    expect(paths).toContain(dirname(process.execPath));
    expect(paths).toContain(localBin);
    expect(envWithManagedToolsPath(augmented).PATH).toBe(augmented.PATH);
    expect(env.PATH).toBe(inheritedPaths.join(delimiter));
    expect(await detectLocalCli('codex', { command, env })).toMatchObject({ installed: true, version: 'codex-cli 2.0.0' });

    writeCliStub(inheritedPaths[0], 'codex', 'codex-cli 1.0.0', command);
    expect(await detectLocalCli('codex', { command, env })).toMatchObject({ installed: true, version: 'codex-cli 1.0.0' });
  });

  test.skipIf(process.platform === 'win32')('probes native user CLI installs from a desktop PATH', async () => {
    const home = tempDir('patrick-cli-desktop-');
    const versionsDir = join(home, '.nvm', 'versions', 'node');
    const commands = { codex: 'patrick-test-codex', grok: 'patrick-test-grok', dsh: 'patrick-test-dsh' };
    writeCliStub(join(versionsDir, 'v9.12.0', 'bin'), 'codex', 'codex-cli 1.0.0', commands.codex);
    writeCliStub(join(versionsDir, 'v26.13.0', 'bin'), 'codex', 'codex-cli 2.0.0', commands.codex);
    writeCliStub(join(home, '.grok', 'bin'), 'grok', 'grok 1.4.0', commands.grok);
    writeCliStub(join(home, '.local', 'bin'), 'dsh', '0.2.2-rc.2', commands.dsh);

    const executor = createLocalDirectExecutor({ commands, env: { HOME: home, PATH: DESKTOP_PATH } });
    expect(await executor.detectAll()).toMatchObject([
      { backend: 'codex', installed: true, version: 'codex-cli 2.0.0' },
      { backend: 'grok', installed: true, version: 'grok 1.4.0' },
      { backend: 'dsh', installed: true, version: '0.2.2-rc.2' },
    ]);
  });

  test.each([
    ['codex', join('.nvm', 'current', 'bin')],
    ['grok', join('.grok', 'bin')],
    ['dsh', join('.local', 'bin')],
  ] as const)(
    'executes %s end-to-end with isolated home, real MCP HarnessRpc calls, streaming stdout, and wrapper terminal receipt',
    async (backend, binDir) => {
      const fx = await createWorkFixture(`attempt-${backend}-sub`);
      const stubDir = tempDir(`patrick-stub-${backend}-`);
      const sourceHome = join(stubDir, 'user-auth-home');
      mkdirSync(sourceHome, { recursive: true });
      if (backend === 'dsh') {
        writeFileSync(join(sourceHome, '.credentials.yaml'), 'version: 1\nrefs: {}\n', { mode: 0o600 });
        const profile = join(sourceHome, 'profiles', 'headless');
        mkdirSync(profile, { recursive: true });
        writeFileSync(join(profile, 'cordis.patch.yml'), `
- id: llm-pi-ai
  config:
    providers:
      native-fixture:
        api: openai-completions
        baseURL: http://127.0.0.1:43210/v1
        models:
          - id: native-fixture-model
          - id: headless-fixture-model
- id: agent-default-model
  config:
    provider: native-fixture
    model: headless-fixture-model
- id: unrelated-fixture-config
  config:
    original: &setting true
    copy: *setting
`, 'utf8');
        writeFileSync(join(sourceHome, 'cordis.patch.yml'), `
- id: agent-default-model
  config:
    provider: native-fixture
    model: native-fixture-model
`, 'utf8');
      } else {
        writeFileSync(join(sourceHome, 'auth.json'), '{"loggedIn":true}\n', { mode: 0o600 });
      }

      const command = `patrick-test-${backend}`;
      writeCliStub(join(stubDir, binDir), backend, `${backend} 1.0.0`, command);
      const executor = createLocalDirectExecutor({
        commands: { [backend]: command },
        env: { HOME: stubDir, PATH: DESKTOP_PATH },
        sourceHomes: { [backend]: sourceHome },
        tempRoot: join(stubDir, 'ephemeral'),
      });

      const chunks: string[] = [];
      const result = await executor.executeAttempt({
        backend,
        subject: {
          kind: 'work',
          work_id: fx.grant.work_id,
          generation: fx.grant.generation,
          judgment_basis: { hash: fx.grant.basis_hash, evidence_watermark: 0 },
          next_action: fx.grant.next_action,
          resume_phase: null,
        },
        grant: fx.grant,
        runtime: { db: fx.db, principal: fx.principal, now: fx.now },
        ledgerDir: fx.ledgerDir,
        prompt: 'Evaluate rollout.md against personal standards.',
        authMode: 'reuse-local-auth',
        paid: null, // Subscription mode: no fixed quote required
        harness: {
          kind: 'start',
          input: {
            db: fx.db,
            principal: { account_id: 'owner', domains: [fx.domain] },
            now: fx.now,
            blobs: fx.blobs,
          },
        },
        onStdout: (chunk) => chunks.push(chunk),
      });

      expect(result.mode).toBe('reuse-local-auth');
      expect(result.receipt.classification).toBe('agent_completed');
      expect(result.receipt.reservation_id).toBeNull();
      expect(result.receipt.session_id).toBe(`${backend}-sess-1`);
      expect(result.processTreeStopped).toBe(true);
      expect(chunks.join('')).toContain(`${backend}-sess-1`);

      const parsedAnswer = JSON.parse(result.parsed.answerText ?? '{}') as {
        backend: string;
        home: string;
        authPresent: boolean;
        hasRoute: boolean;
        hasDshModel: boolean;
        hasDshCredentialStore: boolean;
        hasUnrelatedDshConfig: boolean;
        promptLength: number;
        mcpSummary: {
          tools: string[];
          standardsCount: number;
          knowledgeCount: number;
          untrusted: boolean;
          forbiddenError: boolean;
        };
      };
      expect(parsedAnswer.backend).toBe(backend);
      expect(parsedAnswer.home).not.toBe(sourceHome);
      expect(parsedAnswer.authPresent).toBe(true);
      expect(parsedAnswer.hasRoute).toBe(false);
      expect(parsedAnswer.hasDshModel).toBe(backend === 'dsh');
      expect(parsedAnswer.hasDshCredentialStore).toBe(backend === 'dsh');
      expect(parsedAnswer.hasUnrelatedDshConfig).toBe(false);
      expect(parsedAnswer.promptLength).toBeGreaterThan(10);
      expect(parsedAnswer.mcpSummary).toEqual({
        tools: [
          'patrick-bridge',
          'patrick-judgment',
          'patrick-knowledge',
          'patrick-memory',
          'patrick-standards',
          'patrick-work-context',
        ],
        standardsCount: 1,
        knowledgeCount: 1,
        untrusted: true,
        forbiddenError: true,
      });
      // Ephemeral isolated home is cleaned up and original source home is untouched
      expect(existsSync(result.home)).toBe(false);
      expect(existsSync(join(sourceHome, 'config.toml'))).toBe(false);
      expect(existsSync(result.receipt.persisted_path)).toBe(true);
    },
  );

  test('supports model-route mode and metered paid settlement with variable refund', async () => {
    const fx = await createWorkFixture('attempt-codex-metered');
    const stubDir = tempDir('patrick-stub-metered-');
    const codexBin = writeCliStub(join(stubDir, 'CLI tools'), 'codex', 'codex-cli 0.165.0');
    const executor = createLocalDirectExecutor({
      commands: { codex: codexBin },
      tempRoot: join(stubDir, 'ephemeral'),
      env: { ...process.env, PATRICK_MODEL_TOKEN: 'tok-metered' },
    });

    const result = await executor.executeAttempt({
      backend: 'codex',
      subject: {
        kind: 'work',
        work_id: fx.grant.work_id,
        generation: fx.grant.generation,
        judgment_basis: { hash: fx.grant.basis_hash, evidence_watermark: 0 },
        next_action: fx.grant.next_action,
        resume_phase: null,
      },
      grant: fx.grant,
      runtime: { db: fx.db, principal: fx.principal, now: fx.now },
      ledgerDir: fx.ledgerDir,
      prompt: 'Run metered evaluation.',
      authMode: 'model-route',
      route: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'gpt-5-mini', tokenEnv: 'PATRICK_MODEL_TOKEN' },
      paid: {
        bridge: {
          ...fx.budget,
          settleCall: (id, usage) => fx.budget.settleCall(id, usage, undefined, { allowRefund: true }),
        },
        call: {
          businessId: `work:${fx.grant.work_id}`,
          grantId: fx.grant.grant_id,
          attemptId: fx.grant.attempt_id,
          routeId: 'codex:model-route',
          callId: 'call-codex-metered-1',
          amountMicros: 5000,
        },
        route: HTTP_LLM_ROUTE_PROOF,
      },
      pricing: { inputMicrosPerMillion: 50_000, outputMicrosPerMillion: 100_000, cachedMicrosPerMillion: 0 },
      harness: {
        kind: 'start',
        input: {
          db: fx.db,
          principal: { account_id: 'owner', domains: [fx.domain] },
          now: fx.now,
          blobs: fx.blobs,
        },
      },
    });

    expect(result.mode).toBe('model-route');
    expect(result.receipt.classification).toBe('agent_completed');
    expect(result.receipt.reservation_id).not.toBeNull();
    const report = JSON.parse(result.parsed.answerText ?? '{}') as { hasRoute: boolean; tokenPresent: boolean };
    expect(report.hasRoute).toBe(true);
    expect(report.tokenPresent).toBe(true);

    // 10000 * 50_000 / 1e6 = 500; 2000 * 100_000 / 1e6 = 200 => settled 700, refunded 4300!
    const budgetState = fx.db.prepare('SELECT held_micros, spent_micros FROM business_budgets WHERE business_id=?')
      .get(`work:${fx.grant.work_id}`) as { held_micros: number; spent_micros: number };
    expect(budgetState).toEqual({ held_micros: 0, spent_micros: 700 });
  });

  test.skipIf(process.platform === 'win32')('kills entire process tree including SIGTERM-ignoring grandchild on timeout and abort', async () => {
    const dir = tempDir('patrick-cli-hang-');
    const timeoutPidFile = join(dir, 'timeout-grandchild.pid');
    const abortPidFile = join(dir, 'abort-grandchild.pid');

    const timeoutStub = writeHangingCliStub(join(dir, 't'), timeoutPidFile);
    const timeoutExecutor = createLocalDirectExecutor({
      commands: { codex: timeoutStub },
      tempRoot: join(dir, 't-tmp'),
      killGraceMs: 150,
    });
    const timedOut = await timeoutExecutor.runPrompt({
      backend: 'codex',
      prompt: 'hang until timeout',
      timeoutMs: 350,
    });
    expect(timedOut.completed).toBe(false);
    expect(timedOut.error).toBe('timeout 350ms');
    expect(timedOut.parsed.sessionId).toBe('hang-thread');
    expect(timedOut.processTreeStopped).toBe(true);
    const timeoutGrandchild = Number(readFileSync(timeoutPidFile, 'utf8').trim());
    expect(timeoutGrandchild).toBeGreaterThan(0);
    expect(processTreeStopped(timeoutGrandchild)).toBe(true);

    const abortStub = writeHangingCliStub(join(dir, 'a'), abortPidFile);
    const abortExecutor = createLocalDirectExecutor({
      commands: { codex: abortStub },
      tempRoot: join(dir, 'a-tmp'),
      killGraceMs: 150,
    });
    const controller = new AbortController();
    const aborted = await abortExecutor.runPrompt({
      backend: 'codex',
      prompt: 'hang until abort',
      timeoutMs: 10_000,
      signal: controller.signal,
      // The grandchild emits stdout after installing its handler and writing its PID.
      onStdout: () => {
        if (existsSync(abortPidFile)) controller.abort();
      },
    });
    expect(aborted.completed).toBe(false);
    expect(aborted.error).toBe('aborted');
    expect(aborted.parsed.sessionId).toBe('hang-thread');
    expect(aborted.processTreeStopped).toBe(true);
    const abortGrandchild = Number(readFileSync(abortPidFile, 'utf8').trim());
    expect(abortGrandchild).toBeGreaterThan(0);
    expect(processTreeStopped(abortGrandchild)).toBe(true);
  }, 15_000);
});
