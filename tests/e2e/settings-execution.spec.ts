import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import { createSourceRegistry } from '@patrick/integrations/sources/registry';
import { dispatchSourceWork } from '@patrick/integrations/sources/work-dispatch';
import { createBlobStore, openDatabase } from '@patrick/storage';
import { expect, type Page } from '@playwright/test';
import {
  admitLocalRecoveryGate, DEFAULT_LOCAL_ACCOUNT, DEFAULT_LOCAL_DOMAIN, DEFAULT_LOCAL_MANDATE_TYPE,
} from '../../apps/service/src/local-bootstrap.js';
import { askConsultation, readSetupStatus, test } from './settings-setup-fixture.js';

test.use({ locale: 'en-US' });

const answerFor = (model: string) => `Fixture answered with ${model}.`;
const workTitle = 'Fixture work settings judgment';

function eventStream(events: Array<{ type: string } & Record<string, unknown>>): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function startModel(tokens = { input: 4, output: 2 }) {
  const calls: Array<{ path: string; model: string; authorization?: string; apiKey?: string; probe: boolean }> = [];
  const server = createServer(async (request, response) => {
    const buffers: Buffer[] = [];
    for await (const buffer of request) buffers.push(buffer as Buffer);
    const body = JSON.parse(Buffer.concat(buffers).toString('utf8')) as {
      model: string; stream?: boolean; input?: unknown; messages?: Array<{ content: unknown }>;
    };
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const probe = JSON.stringify(body.input ?? body.messages ?? []).includes('Reply with OK.');
    calls.push({ path, model: body.model, authorization: request.headers.authorization,
      apiKey: request.headers['x-api-key'] as string | undefined, probe });

    if (body.model === 'rejected-model') {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Fixture rejected the credentials' } }));
      return;
    }

    const text = JSON.stringify(body).includes('Evaluate the following work item')
      ? JSON.stringify({
        decision_needed: true,
        title: workTitle,
        summary: 'The embedded worker evaluated the local fixture through the Web-saved model route.',
        recommendation: 'Defer delivery.',
        options: [
          { option_id: 'A', label: 'Defer for review', action: 'defer', disposition: 'deferred', next_action: 'defer' },
          { option_id: 'B', label: 'Draft a plan', action: 'publish_pr', disposition: 'proceed', next_action: 'publish_pr' },
        ],
      })
      : answerFor(body.model);
    if (!body.stream) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(path.endsWith('/responses') ? {
        output: [{ type: 'message', content: [{ type: 'output_text', text }] }], status: 'completed',
      } : path.endsWith('/messages') ? {
        content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: tokens.input, output_tokens: tokens.output },
      } : {
        choices: [{ message: { content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: tokens.input, completion_tokens: tokens.output },
      }));
      return;
    }
    response.setHeader('content-type', 'text/event-stream');
    if (path.endsWith('/responses')) {
      const item = { id: 'msg-fixture', type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
      response.end(eventStream([
        { type: 'response.created', response: { id: 'resp-fixture' } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.output_text.delta', output_index: 0, delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: {
          id: 'resp-fixture', status: 'completed', output: [item], usage: { input_tokens: tokens.input, output_tokens: tokens.output },
        } },
      ]));
      return;
    }
    if (path.endsWith('/messages')) {
      response.end(eventStream([
        { type: 'message_start', message: { id: 'msg-fixture', model: body.model, usage: { input_tokens: tokens.input, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: tokens.output } },
        { type: 'message_stop' },
      ]));
      return;
    }
    const chunk = (delta: Record<string, string>, finishReason: string | null) => ({
      id: 'fixture-chat', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
    const usage = { ...chunk({}, null), choices: [], usage: {
      prompt_tokens: tokens.input, completion_tokens: tokens.output, total_tokens: tokens.input + tokens.output,
    } };
    response.end(`data: ${JSON.stringify(chunk({ role: 'assistant', content: text }, null))}\n\n`
      + `data: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Model fixture did not bind a TCP port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => { if (error) reject(error); else resolve(); });
      server.closeAllConnections();
    }),
  };
}

function card(page: Page) {
  return page.getByTestId('ai-setup-card');
}

async function saveApi(page: Page, endpoint: string, model: string, key = '') {
  await card(page).getByTestId('setup-preset-custom').click();
  await card(page).getByLabel('Base URL', { exact: true }).fill(endpoint);
  await card(page).getByLabel('Model ID', { exact: true }).fill(model);
  await card(page).getByLabel(/^API Key/).fill(key);
  await card(page).getByRole('button', { name: 'Save & Activate Now' }).click();
  await expect(card(page).getByTestId('ai-setup-saved')).toBeVisible();
}

test('reset refreshes the settings form and returns downstream execution to the environment', async ({ page, runDesk }) => {
  const model = await startModel();
  const options = { env: {
    PATRICK_BACKEND: 'http-llm', PATRICK_MODEL_BASE_URL: `${model.url}/environment/v1`,
    PATRICK_MODEL_ID: 'environment-model', PATRICK_MODEL_TOKEN: 'fixture-environment-key',
  } };
  try {
    const desk = await runDesk(options);
    await page.goto(`${desk.url}/settings/execution`);
    await expect(card(page).getByTestId('ai-setup-active-source')).toContainText('Local Environment Variables');
    await card(page).getByTestId('setup-use-env-btn').click();
    await expect(card(page).getByTestId('ai-setup-active-source')).toContainText('Web Workbench');
    expect(await readSetupStatus(page, desk.url)).toMatchObject({ ai: { model_id: 'environment-model', has_api_key: true } });

    await saveApi(page, `${model.url}/web/v1`, 'web-model', 'fixture-web-key');
    await page.reload();
    await expect(card(page).getByLabel('Model ID', { exact: true })).toHaveValue('web-model');
    await askConsultation(page, 'Verify the saved Web route.', answerFor('web-model'));
    expect(model.calls.at(-1)).toMatchObject({ path: '/web/v1/chat/completions', authorization: 'Bearer fixture-web-key' });

    await card(page).getByLabel('Model ID', { exact: true }).fill('web-edited-model');
    await card(page).getByRole('button', { name: 'Save & Activate Now' }).click();
    await expect(card(page).getByTestId('ai-setup-saved')).toBeVisible();
    await askConsultation(page, 'Verify key reuse at the same Web address.', answerFor('web-edited-model'));
    expect(model.calls.at(-1)).toMatchObject({ path: '/web/v1/chat/completions', authorization: 'Bearer fixture-web-key' });

    await card(page).getByLabel(/^API Key/).fill('unsaved-fixture-key');
    await card(page).getByRole('button', { name: 'Reset Saved Web Config' }).click();
    await expect(card(page).getByTestId('ai-setup-active-source')).toContainText('Local Environment Variables');
    expect(await readSetupStatus(page, desk.url)).toMatchObject({ active_source: 'env', ai: { model_id: 'environment-model' } });
    await askConsultation(page, 'Verify the restored environment route.', answerFor('environment-model'));
    expect(model.calls.at(-1)).toMatchObject({ path: '/environment/v1/chat/completions', authorization: 'Bearer fixture-environment-key' });
    await expect(card(page).getByLabel('Model ID', { exact: true })).toHaveValue('environment-model');
    await expect(card(page).getByLabel('Base URL', { exact: true })).toHaveValue(options.env.PATRICK_MODEL_BASE_URL);
    await expect(card(page).getByLabel(/^API Key/)).toHaveValue('');

    await runDesk(options);
    await page.reload();
    await expect(card(page).getByTestId('ai-setup-active-source')).toContainText('Local Environment Variables');
    await expect(card(page).getByLabel('Model ID', { exact: true })).toHaveValue('environment-model');
  } finally {
    await model.close();
  }
});

test('resaving an adopted ACP configuration preserves every argument in the real subprocess', async ({ page, runDesk, fixtureDir }) => {
  const agent = join(fixtureDir, 'agent with spaces.mjs');
  writeFileSync(agent, `import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  const result = method === 'session/new' ? { sessionId: 'local-fixture' }
    : method === 'session/prompt' ? { text: args.length === 2 && args[0] === 'two words' && args[1] === ''
      ? 'ACP preserved both argument boundaries.' : 'ACP received different arguments.' } : {};
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
`);
  const args = [agent, 'two words', ''];
  const desk = await runDesk({ env: { PATRICK_BACKEND: 'acp', PATRICK_ACP_CMD: process.execPath, PATRICK_ACP_ARGS: JSON.stringify(args) } });
  await page.goto(`${desk.url}/settings/execution`);
  await card(page).getByTestId('setup-use-env-btn').click();
  await expect(card(page).getByTestId('ai-setup-active-source')).toContainText('Web Workbench');
  expect(await readSetupStatus(page, desk.url)).toMatchObject({ ai: { backend: 'acp', args } });
  await askConsultation(page, 'Check the adopted ACP argument vector.', 'ACP preserved both argument boundaries.');
  await page.reload();
  await expect(card(page).getByLabel('Local Agent / Protocol Mode')).toHaveValue('acp');
  await card(page).getByRole('button', { name: 'Save & Activate Now' }).click();
  await expect(card(page).getByTestId('ai-setup-saved')).toBeVisible();
  expect(await readSetupStatus(page, desk.url)).toMatchObject({ ai: { backend: 'acp', args } });
  await askConsultation(page, 'Check the real ACP argument vector.', 'ACP preserved both argument boundaries.');
});

const API_CASES = [
  { preset: 'openai', provider: 'openai', model: 'gpt-4o-mini', engine: 'pi', protocol: 'openai-responses', leaf: 'responses' },
  { preset: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-4-5', engine: 'pi', protocol: 'anthropic-messages', leaf: 'messages' },
  { preset: 'deepseek', provider: 'deepseek', model: 'deepseek-chat', engine: 'pi', protocol: 'openai-chat', leaf: 'chat/completions' },
  { preset: 'gemini', provider: 'google', model: 'gemini-2.5-flash', engine: 'pi', protocol: 'openai-chat', leaf: 'chat/completions' },
  { preset: 'custom', provider: 'openai', model: 'local-chat', engine: 'http-llm', protocol: 'openai-chat', leaf: 'chat/completions' },
  { preset: 'custom', provider: 'openai', model: 'local-response', engine: 'http-llm', protocol: 'openai-responses', leaf: 'responses' },
  { preset: 'anthropic', provider: 'anthropic', model: 'claude-sonnet-4-5', engine: 'http-llm', protocol: 'anthropic-messages', leaf: 'messages' },
] as const;

for (const choice of API_CASES) {
  test(`${choice.preset} / ${choice.engine} / ${choice.protocol} probes, persists, and answers using the saved route`, async ({ page, runDesk }) => {
    const model = await startModel();
    try {
      const desk = await runDesk();
      const firstRun = choice.model === 'local-response';
      await page.goto(`${desk.url}/${firstRun ? 'setup' : 'settings/execution'}`);
      const setup = card(page);
      await setup.getByTestId(`setup-preset-${choice.preset}`).click();
      await expect(setup.getByTestId('setup-advanced-options')).toHaveAttribute('open');
      const baseUrl = `${model.url}/${choice.preset}/v1`;
      const engine = setup.getByLabel('Execution Engine');
      const protocol = setup.getByLabel('Wire Protocol');
      const modelId = setup.getByLabel('Model ID', { exact: true });
      await expect(engine).toHaveValue(choice.preset === 'custom' ? 'http-llm' : 'pi');
      await engine.selectOption(choice.engine);
      if (choice.preset !== 'custom') await expect(modelId).toHaveValue(choice.model);
      await protocol.selectOption(choice.protocol);
      await setup.getByLabel('Base URL', { exact: true }).fill(`${baseUrl}/${choice.leaf}`);
      const credential = choice.model === 'local-chat' ? '' : 'fixture-api-key';
      await setup.getByLabel(/^API Key/).fill(credential);

      if (firstRun) {
        await modelId.fill('rejected-model');
        await setup.getByTestId('setup-test-and-start-btn').click();
        await expect(setup.getByTestId('setup-test-result')).toContainText('Invalid API Key');
        expect(await readSetupStatus(page, desk.url)).toMatchObject({ needs_setup: true, active_source: 'none', ai: { backend: null } });
        await modelId.fill(choice.model);
        await setup.getByTestId('setup-test-and-start-btn').click();
        await expect(page).toHaveURL(`${desk.url}/knowledge`);
      } else {
        await modelId.fill(choice.model);
        await setup.getByRole('button', { name: 'Test Connection' }).click();
        await expect(setup.getByTestId('setup-test-result')).toContainText('Connected');
        expect(await readSetupStatus(page, desk.url)).toMatchObject({ active_source: 'none' });
        await setup.getByRole('button', { name: 'Save & Activate Now' }).click();
        await expect(setup.getByTestId('ai-setup-saved')).toBeVisible();
      }

      const saved = await readSetupStatus(page, desk.url);
      expect(saved).toMatchObject({
        active_source: 'web', needs_setup: false, ai: {
          backend: choice.engine, provider: choice.provider, preset_id: choice.preset,
          protocol: choice.protocol, base_url: baseUrl, model_id: choice.model, has_api_key: Boolean(credential),
        },
      });
      if (credential) expect(JSON.stringify(saved)).not.toContain(credential);
      await runDesk();
      await page.goto(`${desk.url}/settings/execution`);
      await expect(modelId).toHaveValue(choice.model);
      await expect(engine).toHaveValue(choice.engine);
      await expect(protocol).toHaveValue(choice.protocol);
      await askConsultation(page, 'Which model answered through the saved settings?', answerFor(choice.model));
      const auth = choice.protocol === 'anthropic-messages'
        ? { apiKey: credential } : { authorization: `Bearer ${credential || 'local'}` };
      const expectedCall = { path: `/${choice.preset}/v1/${choice.leaf}`, model: choice.model, ...auth };
      expect(model.calls).toEqual(expect.arrayContaining([expect.objectContaining({ ...expectedCall, probe: true })]));
      expect(model.calls.at(-1)).toMatchObject({ ...expectedCall, probe: false });
      if (choice.preset === 'openai') {
        const db = openDatabase(desk.databasePath);
        try {
          expect(db.prepare(`SELECT s.input_tokens, s.output_tokens, s.cost_micros, r.status,
            r.amount_micros AS reserved_micros, u.amount_micros AS settled_micros
            FROM spend_logs s
            JOIN budget_reservations r ON r.call_id = 'consultation:' || s.consultation_id
            JOIN usage_receipts u ON u.reservation_id = r.reservation_id
            WHERE s.backend = 'pi-agent' AND s.model = ?`).get(choice.model)).toMatchObject({
            input_tokens: 4, output_tokens: 2, cost_micros: 2, status: 'settled',
            reserved_micros: 100, settled_micros: 100,
          });
        } finally {
          db.close();
        }
      }
    } finally {
      await model.close();
    }
  });
}

test('adopting an implicit Pi route keeps the protocol already answering consultations', async ({ page, runDesk }) => {
  // Keep this transport regression independent of the fixed-price consultation receipt.
  const model = await startModel({ input: 400, output: 67 });
  try {
    const desk = await runDesk({ env: {
      PATRICK_BACKEND: 'pi', PATRICK_MODEL_BASE_URL: `${model.url}/env-pi/v1`,
      PATRICK_MODEL_ID: 'gpt-4o-mini', PATRICK_MODEL_TOKEN: 'fixture-pi-token',
    } });
    await page.goto(`${desk.url}/settings/execution`);
    await askConsultation(page, 'Verify the Pi environment route before adopting it.', answerFor('gpt-4o-mini'));
    expect(model.calls.at(-1)).toMatchObject({ path: '/env-pi/v1/responses', probe: false });
    await card(page).getByTestId('setup-use-env-btn').click();
    await expect(card(page).getByTestId('ai-setup-active-source')).toContainText('Web Workbench');
    await askConsultation(page, 'Verify the adopted Pi environment route.', answerFor('gpt-4o-mini'));
    expect(model.calls.at(-1)).toMatchObject({ path: '/env-pi/v1/responses', probe: false });
    await runDesk();
    await page.reload();
    await expect(card(page).getByLabel('Wire Protocol')).toHaveValue('openai-responses');
    await card(page).getByRole('button', { name: 'Test Connection' }).click();
    await expect(card(page).getByTestId('setup-test-result')).toContainText('Connected');
    expect(model.calls.at(-1)).toMatchObject({ path: '/env-pi/v1/responses', probe: true });
    await askConsultation(page, 'Verify the persisted Pi route without environment credentials.', answerFor('gpt-4o-mini'));
    expect(model.calls.at(-1)).toMatchObject({ path: '/env-pi/v1/responses', probe: false });
  } finally {
    await model.close();
  }
});

test('the embedded work runtime judges a local source using the immediately saved execution settings', async ({ page, runDesk, fixtureDir }) => {
  const model = await startModel();
  try {
    const desk = await runDesk();
    await page.goto(`${desk.url}/settings/execution`);
    await saveApi(page, `${model.url}/work/v1`, 'work-judge-model');

    const source = join(fixtureDir, 'work-source');
    const note = 'release-plan.md';
    mkdirSync(source);
    const db = openDatabase(desk.databasePath);
    try {
      expect(admitLocalRecoveryGate(db, DEFAULT_LOCAL_DOMAIN)).toBe(true);
      const registry = createSourceRegistry(db, { blobs: createBlobStore(join(desk.dataDir, 'blobs')) });
      const registered = await registry.enableSource({ accountId: DEFAULT_LOCAL_ACCOUNT, dataDomain: DEFAULT_LOCAL_DOMAIN }, {
        type: 'directory', target: source, hasTriggerRule: true, triggerMandateTypeId: DEFAULT_LOCAL_MANDATE_TYPE,
      });
      expect(registered.accepted).toBe(true);
      expect((await registry.collectSource(registered.sourceId, registered.configRevision)).accepted).toBe(true);
      writeFileSync(join(source, note), '# Release plan\n\nCheck rollback and recovery.');
      await expect.poll(async () => {
        await registry.wakeDirectory(registered.sourceId, note);
        return db.prepare('SELECT 1 FROM source_revisions WHERE source_id = ?').get(registered.sourceId);
      }).toBeTruthy();

      expect(desk.hub).not.toBeNull();
      const published = await dispatchSourceWork(db, desk.hub!.client);
      expect(published.deferred).toEqual([]);
      const work = db.prepare('SELECT work_id FROM work_generations LIMIT 1').get() as { work_id: string } | undefined;
      expect(work).toBeDefined();
      await expect.poll(() => model.calls.at(-1)).toMatchObject({
        path: '/work/v1/chat/completions', model: 'work-judge-model', probe: false,
      });
      await page.goto(`${desk.url}/decisions`);
      await expect(page.getByText(workTitle, { exact: true })).toBeVisible();
      expect(model.calls.at(-1)).toMatchObject({ path: '/work/v1/chat/completions', model: 'work-judge-model', probe: false });
      expect(db.prepare("SELECT work_id FROM spend_logs WHERE backend = 'http-llm' AND model = ? AND status = 'ok'")
        .get('work-judge-model')).toMatchObject({ work_id: expect.any(String) });
    } finally {
      db.close();
    }
  } finally {
    await model.close();
  }
});

function writeCliFixture(path: string, mode: string) {
  writeFileSync(path, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const usage = { input_tokens: 4, output_tokens: 2 };
const mode = ${JSON.stringify(mode)};
const text = \`The \${mode} fixture answered.\`;
const send = event => console.log(JSON.stringify(event));
if (argv.includes('--version')) {
  console.log(\`\${mode} 1.2.3-fixture\`);
  process.exit(0);
}
if (process.env.PATRICK_SETTINGS_CLI_EVENTS) {
  appendFileSync(process.env.PATRICK_SETTINGS_CLI_EVENTS, mode + '\\n');
}
if (mode === 'codex' && argv.includes('exec')) {
  send({ type: 'thread.started', thread_id: 'fixture-session' });
  send({ type: 'item.completed', item: { type: 'agent_message', text } });
  send({ type: 'turn.completed', usage });
} else if (mode === 'grok' && argv.includes('--prompt-file')) {
  send({ stopReason: 'end_turn', sessionId: 'fixture-session', text, usage });
} else if (mode === 'dsh') {
  send({ type: 'session', sessionId: 'fixture-session' });
  send({ type: 'status', phase: 'step_end', usage: { inputTokens: 4, outputTokens: 2 } });
  send({ type: 'final', sessionId: 'fixture-session', reason: { kind: 'completed' }, text });
} else if (mode === 'pi-rpc' && argv.includes('rpc') && argv.includes('fixture value')) {
  let input = '';
  for await (const chunk of process.stdin) input += String(chunk);
  if (JSON.parse(input).type !== 'prompt') process.exit(2);
  send({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text }], usage: { input: 4, output: 2 } }] });
} else {
  process.exit(2);
}
`, { mode: 0o700 });
}

function installCliFixtures(dir: string) {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const mode of ['codex', 'grok', 'dsh', 'pi']) {
    writeCliFixture(join(bin, mode), mode);
  }
  return [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);
}

for (const mode of ['codex', 'grok', 'dsh', 'pi-rpc'] as const) {
  test(`${mode} is discovered or probed and the saved executable answers a consultation after restart`, async ({ page, runDesk, fixtureDir }) => {
    test.skip(process.platform === 'win32', 'CLI fixtures use POSIX executable scripts');
    const model = await startModel();
    try {
      const executable = join(fixtureDir, `${mode} fixture executable`);
      const events = join(fixtureDir, 'cli-events.log');
      writeCliFixture(executable, mode);
      const options = {
        env: {
          PATH: installCliFixtures(fixtureDir),
          PATRICK_BACKEND: 'http-llm',
          PATRICK_MODEL_BASE_URL: `${model.url}/only-fixture/v1`,
          PATRICK_MODEL_ID: 'isolated-cli-route',
          PATRICK_MODEL_TOKEN: '{{SECRET_d89p5i2f}}',
          PATRICK_SETTINGS_CLI_EVENTS: events,
        },
        setup: {},
      };
      const desk = await runDesk(options);
      await page.goto(`${desk.url}/settings/execution`);
      const setup = card(page);
      await expect(setup.getByTestId('ai-setup-active-source')).toContainText('Local Environment Variables');
      await setup.getByRole('button', { name: 'Local CLI / ACP / pi-rpc' }).click();
      await expect(setup.getByTestId('setup-detected-clis')).toContainText('codex: installed (codex 1.2.3-fixture)');
      await expect(setup.getByTestId('setup-detected-clis')).toContainText('grok: installed (grok 1.2.3-fixture)');
      await expect(setup.getByTestId('setup-detected-clis')).toContainText('dsh: installed (dsh 1.2.3-fixture)');
      await expect(setup.getByTestId('setup-detected-clis')).toContainText('pi: installed (pi 1.2.3-fixture)');
      await setup.getByLabel('Local Agent / Protocol Mode').selectOption(mode);
      await setup.getByLabel('Executable Command').fill(executable);
      const args = mode === 'pi-rpc' ? ['--mode', 'rpc', 'fixture value'] : [];
      if (mode === 'pi-rpc') await setup.getByLabel(/^Extra Arguments/).fill(JSON.stringify(args));
      await setup.getByTestId('setup-test-and-start-btn').click();
      await expect(setup.getByTestId('setup-test-result')).toContainText('CLI executable found');
      await expect(setup.getByTestId('ai-setup-saved')).toBeVisible();
      expect(await readSetupStatus(page, desk.url)).toMatchObject({
        active_source: 'web', ai: { backend: mode, command: executable, args },
      });

      await runDesk(options);
      await page.reload();
      await expect(setup.getByLabel('Local Agent / Protocol Mode')).toHaveValue(mode);
      await expect(setup.getByLabel('Executable Command')).toHaveValue(executable);
      await askConsultation(page, `Check the actual ${mode} executable.`, `The ${mode} fixture answered.`);
      expect(existsSync(events) ? readFileSync(events, 'utf8').trim() : null).toBe(mode);
      expect(model.calls).toEqual([]);
    } finally {
      await model.close();
    }
  });
}

test('switching from pi-rpc to ACP requires an ACP command before the service reports a valid configuration', async ({ page, runDesk, fixtureDir }) => {
  test.skip(process.platform === 'win32', 'CLI fixtures use POSIX executable scripts');
  const desk = await runDesk({ env: { PATRICK_BACKEND: 'pi-rpc', PATH: installCliFixtures(fixtureDir) }, setup: {} });
  await page.goto(`${desk.url}/settings/execution`);
  const setup = card(page);
  await expect(setup.getByTestId('ai-setup-active-source')).toContainText('Local Environment Variables');
  await expect(setup.getByLabel('Executable Command')).toHaveValue('pi');
  await setup.getByLabel('Local Agent / Protocol Mode').selectOption('acp');
  await setup.getByRole('button', { name: 'Test Connection' }).click();
  await expect(setup.getByTestId('setup-test-result')).toContainText('Check Configuration');
  expect(await readSetupStatus(page, desk.url)).toMatchObject({ active_source: 'env', ai: { backend: 'pi-rpc' } });
});
