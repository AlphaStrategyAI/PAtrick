import { join } from 'node:path';
import { createCredentialStore } from '@patrick/host';
import { startLocalServer } from '../../apps/service/src/server.js';
import {
  createLiveFeishuTestOutbound, createLoopbackFeishuTransport, probeFeishuApp,
} from '../../packages/integrations/feishu/live-adapter.js';
import {
  createFeishuWsReceiver, createLoopbackWsClientFactory, type FeishuWsReceiver,
} from '../../packages/integrations/feishu/ws-receiver.js';

const [dataDir, providerOrigin, webDistDir] = process.argv.slice(2);
if (!dataDir || !providerOrigin || !process.send) throw new Error('Missing Feishu restart fixture parameters');

const credentials = createCredentialStore(join(dataDir, 'credentials', 'feishu'));
const transport = createLoopbackFeishuTransport(providerOrigin);
const wsUrl = new URL('/ws', providerOrigin);
wsUrl.protocol = 'ws:';
const connect = createLoopbackWsClientFactory(wsUrl.toString());
let receiver: FeishuWsReceiver | undefined;

const service = await startLocalServer({
  env: {}, host: '127.0.0.1', port: 0, dataDir, webDistDir, feishu: false, hub: 'disabled',
  setup: { cliProbes: () => [] },
  appOptions: ({ accountId, domain }) => ({
    feishuCredentials: credentials,
    localRuntime: ({ db, answerHub, now, signal }) => {
      receiver = createFeishuWsReceiver({
        db, credentials, hub: answerHub, now, signal, accountId, domain,
        async clientFactory(parameters) {
          // The loopback WebSocket has no token handshake. Verify the credential
          // supplied by the receiver at the fixture's HTTP provider before opening it.
          const app = await probeFeishuApp({
            appId: parameters.appId, appSecret: parameters.appSecret, signal: parameters.signal, transport,
          });
          if (app.tenant_key !== parameters.tenantKey) throw new Error('Feishu restart tenant mismatch');
          return connect(parameters);
        },
      });
      return { feishuTestOutbound: createLiveFeishuTestOutbound({ db, credentials, transport }) };
    },
  }),
});

async function close() {
  receiver?.stop();
  try { await receiver?.join(); }
  finally { await service.close(); }
}

process.once('disconnect', () => {
  void close().catch(() => { process.exitCode = 1; });
});

try {
  const started = await receiver?.start();
  if (!started?.started) throw new Error('Restarted Feishu receiver did not open its WebSocket');
  process.send({ origin: service.origin, pid: process.pid });
} catch (error) {
  await close();
  throw error;
}
