import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { canonicalPayload, type Json } from '@patrick/contracts';
import { encodeHubAnswer, type LocalHubPort } from '@patrick/integrations/autoloop/answers';
import { canUseVaultLocation, confirmVault, inspectVault, loadVault, pinVaultLocation, probeVaultConfirmation, relocateVault, validateVaultRelocation,
  VaultConfirmationBlocked, VaultRelocationBlocked } from '@patrick/integrations/vault/connection';
import { createFeishuChannel, feishuConnectionId } from '../../../../packages/integrations/feishu/connection.js';
import type { CredentialStore } from '@patrick/host';
import type { SqliteDatabase } from '@patrick/storage';
import type { Principal } from '../auth.js';
import { ApiError } from '../errors.js';
import { assertSettingsControl } from './authority.js';
import { SettingsApplyBlocked, type SettingsDraft, type SettingsHandler } from './changes.js';

export type FeishuLiveProbe = (input: Readonly<{
  appId: string;
  appSecret: string;
}>) => Promise<Readonly<{ tenant_key: string }> | null>;

const DEFAULT_FEISHU_CREDENTIAL_TTL_MS = 365 * 24 * 60 * 60 * 1000;

type Input = { db: SqliteDatabase; credentials: CredentialStore; now: () => Date; hub: () => LocalHubPort; host?: string;
  localControlTrust?: boolean;
  /** The provider that holds the Feishu app secret; the session store is not one. */
  feishuCredentials?: CredentialStore;
  /** Optional live Feishu credential probe; without it, connections keep pending-tenant / NATIVE_PROBE_REQUIRED. */
  feishuProbe?: FeishuLiveProbe;
  /** Durable TTL used when persisting verified Feishu credentials into feishuCredentials. */
  feishuCredentialTtlMs?: number };
type VaultClient = { device_id: string; mapping_revision: number };
type Channel = { connection_id: string; status: string; transport_mode: string; config_revision: number; binding_revision: number;
  app_id: string; tenant_key: string; reason_code: string | null; credential_ref: string; owner_open_id: string | null; chat_id: string | null;
  credential_version: number; channel_incarnation: number; connection_epoch: number; current_test_id: string | null;
  verified_hash: string | null; test_binding_id: string | null; test_message_id: string | null; test_inbound_evidence: string | null };
const hash = (value: Json) => createHash('sha256').update(canonicalPayload(value)).digest('hex');
const device = (value: Json): string => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 ||
      typeof value.device_id !== 'string' || !value.device_id || value.device_id.length > 160) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'settings_input' });
  }
  return value.device_id;
};

export function builtinSettingsHandlers(options: Input): Record<string, SettingsHandler> {
  const { db, credentials, now, hub, feishuCredentials, feishuProbe } = options;
  const feishuCredentialTtlMs = options.feishuCredentialTtlMs ?? DEFAULT_FEISHU_CREDENTIAL_TTL_MS;
  const host = options.host ?? hostname();
  const authorize: SettingsHandler['authorize'] = (principal, draft, proof, receiptId) => assertSettingsControl(
    db, credentials, principal, now(), receiptId,
    { operation: draft.operation, target: draft.target, domain: draft.domain, draftHash: proof.draft_hash,
      validationId: proof.validation_id, objectRevision: proof.base_revision },
  );

  function vaultFor(principal: Principal, draft: SettingsDraft, id = device(draft.input)) {
    const record = loadVault(db, draft.target);
    if (!record || record.account_id !== principal.account_id || record.data_domain !== draft.domain || record.capture_host !== host) denied();
    const client = db.prepare('SELECT device_id,mapping_revision FROM vault_clients WHERE vault_id=? AND device_id=?')
      .get(draft.target, id) as VaultClient | undefined;
    if (!client) denied();
    return { record, client };
  }
  const existingVault: SettingsHandler = {
    binding(principal, draft) {
      const { record, client } = vaultFor(principal, draft);
      return { revision: record.config_revision, deviceId: client.device_id, identityId: host,
        scopeHash: hash([record.scope_hash, record.root_identity, record.connection_epoch, record.status, client.mapping_revision]) };
    },
    async validate(principal, draft) {
      const { record } = vaultFor(principal, draft);
      return { valid: await probeVaultConfirmation(record) };
    },
    authorize,
    async apply(principal, draft, proof, beforeWrite) {
      const { record, client } = vaultFor(principal, draft);
      if (record.config_revision !== proof.base_revision || record.status !== 'awaiting_confirmation') {
        throw new SettingsApplyBlocked('confirmation_changed');
      }
      try { await confirmVault(db, client.device_id, record.vault_id, now().toISOString(), { beforeWrite }); }
      catch (error) {
        if (error instanceof VaultConfirmationBlocked) throw new SettingsApplyBlocked(error.reason);
        throw error;
      }
      return { revision: record.config_revision, effects: [{ item: 'vault_connection', outcome: 'applied', revision: record.config_revision }] };
    },
    async recheck(principal, draft) {
      const { record, client } = vaultFor(principal, draft);
      const check = await inspectVault(db, client.device_id, record.vault_id);
      const verified = check.status === 'connected' && check.collection_status === 'ready';
      return { verified, ...(!verified ? { issue: 'vault_recheck' } : {}) };
    },
  };

  function vaultRelocationFor(principal: Principal, draft: SettingsDraft) {
    const input = draft.input;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2 ||
        typeof input.root_path !== 'string' || input.root_path.length > 2048 || input.root_path.includes('\0') || !isAbsolute(input.root_path)) {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'settings_input' });
    }
    const { record, client } = vaultFor(principal, draft, device({ device_id: input.device_id }));
    return { record, client, requestedPath: input.root_path, replacement: pinVaultLocation(input.root_path) };
  }

  const changedVault: SettingsHandler = {
    binding(principal, draft) {
      const { record, client, replacement } = vaultRelocationFor(principal, draft);
      return { revision: record.config_revision, deviceId: client.device_id, identityId: host,
        scopeHash: hash([record, client.mapping_revision, replacement ? [replacement.path, replacement.identity, replacement.birthtimeNs] : null]) };
    },
    async validate(principal, draft) {
      const { record, replacement } = vaultRelocationFor(principal, draft);
      return { valid: await validateVaultRelocation(db, record, replacement) };
    },
    authorize,
    async apply(principal, draft, proof, beforeWrite) {
      try {
        const { record, client, replacement } = vaultRelocationFor(principal, draft);
        if (record.config_revision !== proof.base_revision) throw new SettingsApplyBlocked('confirmation_changed');
        const revision = await relocateVault(db, record, client, replacement, beforeWrite);
        return { revision, effects: [{ item: 'vault_connection', outcome: 'applied', revision }] };
      } catch (error) {
        if (error instanceof VaultRelocationBlocked) throw new SettingsApplyBlocked(error.reason);
        if (error instanceof ApiError && error.params.reason === 'settings_target') throw new SettingsApplyBlocked('binding_changed');
        throw error;
      }
    },
    async recheck(principal, draft, applied) {
      const { record, client, requestedPath, replacement } = vaultRelocationFor(principal, draft);
      if (record.config_revision !== applied.revision || replacement?.path !== record.root_path || replacement.identity !== record.root_identity) {
        return { verified: false, issue: 'vault_recheck' };
      }
      const check = await inspectVault(db, client.device_id, record.vault_id);
      if (check.status !== 'connected' || check.collection_status !== 'ready') return { verified: false, issue: 'vault_recheck' };
      return { verified: true, assertProjectionCurrent: () => {
        const current = loadVault(db, record.vault_id);
        const mappingRevision = db.prepare('SELECT mapping_revision FROM vault_clients WHERE vault_id=? AND device_id=?')
          .pluck().get(record.vault_id, client.device_id);
        const path = pinVaultLocation(requestedPath);
        if (!current || hash(current) !== hash(record) || mappingRevision !== client.mapping_revision || path?.path !== record.root_path ||
            path.identity !== record.root_identity || path.birthtimeNs !== replacement.birthtimeNs || !canUseVaultLocation(path)) {
          throw new SettingsApplyBlocked('vault_recheck');
        }
      } };
    },
  };

  function channelFor(principal: Principal, draft: SettingsDraft, allowInput = false) {
    if (!allowInput && draft.input !== null) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'settings_input' });
    const row = db.prepare(`SELECT c.connection_id,c.status,c.transport_mode,c.config_revision,c.binding_revision,c.credential_version,
      c.app_id,c.tenant_key,c.reason_code,c.credential_ref,c.owner_open_id,c.chat_id,c.channel_incarnation,c.connection_epoch,c.current_test_id,
      t.binding_id AS test_binding_id,t.message_id AS test_message_id,t.inbound_evidence AS test_inbound_evidence,
      CASE WHEN t.status='verified' THEN t.preview_hash ELSE NULL END AS verified_hash
      FROM channel_connections c LEFT JOIN channel_tests t ON t.test_id=c.current_test_id
        AND t.connection_id=c.connection_id AND t.account_id=c.account_id AND t.data_domain=c.data_domain
      WHERE c.connection_id=? AND c.account_id=? AND c.data_domain=?`).get(draft.target, principal.account_id, draft.domain) as Channel | undefined;
    if (!row) denied();
    return row;
  }

  /** The connection of the account in this domain, if one is configured. */
  function existingChannel(principal: Principal, draft: SettingsDraft) {
    return db.prepare(`SELECT connection_id,config_revision,credential_version,binding_revision,channel_incarnation,
      connection_epoch,status,app_id,tenant_key,reason_code,credential_ref FROM channel_connections
      WHERE account_id=? AND data_domain=? ORDER BY updated_at DESC LIMIT 1`).get(
      principal.account_id, draft.domain) as {
      connection_id: string; config_revision: number; credential_version: number; binding_revision: number;
      channel_incarnation: number; connection_epoch: number; status: string; app_id: string;
      tenant_key: string; reason_code: string | null; credential_ref: string;
    } | undefined;
  }

  function hasFeishuSecret(reference: string): boolean {
    if (!feishuCredentials) return false;
    const resolved = feishuCredentials.resolve(reference);
    if (!resolved) return false;
    resolved.fill(0);
    return true;
  }

  async function probeFeishuCandidate(appId: string, credentialRef: string): Promise<
    { ok: true; tenantKey: string | null } | { ok: false; reason: 'candidate_credential_unavailable' | 'feishu_probe_failed' }
  > {
    if (!feishuCredentials) return { ok: false, reason: 'candidate_credential_unavailable' };
    const secretBytes = feishuCredentials.resolve(credentialRef);
    if (!secretBytes) return { ok: false, reason: 'candidate_credential_unavailable' };
    try {
      if (!feishuProbe) return { ok: true, tenantKey: null };
      const appSecret = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(secretBytes);
      const probed = await feishuProbe({ appId, appSecret });
      const tenantKey = typeof probed?.tenant_key === 'string' ? probed.tenant_key.trim() : '';
      if (!tenantKey || tenantKey === 'pending-tenant') {
        return { ok: false, reason: 'feishu_probe_failed' };
      }
      return { ok: true, tenantKey };
    } catch {
      return { ok: false, reason: 'feishu_probe_failed' };
    } finally {
      secretBytes.fill(0);
    }
  }

  function persistFeishuCredential(credentialRef: string): string {
    if (!feishuCredentials) throw new SettingsApplyBlocked('candidate_credential_unavailable');
    const secretBytes = feishuCredentials.resolve(credentialRef);
    if (!secretBytes) throw new SettingsApplyBlocked('candidate_credential_unavailable');
    try {
      return feishuCredentials.put(secretBytes, feishuCredentialTtlMs);
    } finally {
      secretBytes.fill(0);
    }
  }
  const enabledChannel: SettingsHandler = {
    binding(principal, draft) {
      const row = channelFor(principal, draft);
      return { revision: row.config_revision, deviceId: host, identityId: row.connection_id,
        scopeHash: hash([row.binding_revision, row.credential_version, row.channel_incarnation, row.connection_epoch,
          row.app_id, row.tenant_key, row.credential_ref, row.owner_open_id, row.chat_id, row.status, row.transport_mode,
          row.current_test_id, row.verified_hash, row.test_binding_id, row.test_message_id, row.test_inbound_evidence]) };
    },
    async validate(principal, draft) {
      const row = channelFor(principal, draft);
      return { valid: row.status === 'needs_enable' && row.verified_hash !== null };
    },
    authorize,
    async apply(principal, draft, proof, beforeWrite) {
      const row = channelFor(principal, draft);
      if (row.config_revision !== proof.base_revision || row.status !== 'needs_enable' || !row.verified_hash || !row.current_test_id) {
        throw new SettingsApplyBlocked('confirmation_changed');
      }
      const endpoint = createFeishuChannel(db, { domain: draft.domain, connectionId: row.connection_id, now, hub: hub(), encode: encodeHubAnswer });
      await endpoint.applyTrustedEnable({ connection_id: row.connection_id, account_id: principal.account_id, test_id: row.current_test_id,
        preview_hash: row.verified_hash, binding_revision: row.binding_revision, config_revision: row.config_revision,
        credential_version: row.credential_version, incarnation: row.channel_incarnation, epoch: row.connection_epoch }, { beforeWrite });
      return { revision: row.config_revision, effects: [{ item: 'feishu_mode', outcome: 'applied', revision: row.config_revision }] };
    },
    async recheck(principal, draft) {
      const verified = channelFor(principal, draft).status === 'ready';
      return { verified, ...(!verified ? { issue: 'feishu_recheck' } : {}) };
    },
  };
  const disabledChannel: SettingsHandler = {
    binding: enabledChannel.binding,
    async validate(principal, draft) {
      return { valid: channelFor(principal, draft).status === 'ready' };
    },
    authorize,
    async apply(principal, draft, proof, beforeWrite) {
      const row = channelFor(principal, draft);
      if (row.config_revision !== proof.base_revision || row.status !== 'ready') throw new SettingsApplyBlocked('confirmation_changed');
      const endpoint = createFeishuChannel(db, { domain: draft.domain, connectionId: row.connection_id, now, hub: hub(), encode: encodeHubAnswer });
      const result = await endpoint.disableTrusted({ accountId: principal.account_id, configRevision: row.config_revision,
        epoch: row.connection_epoch }, { beforeWrite });
      return { revision: result.epoch, effects: [{ item: result.status === 'draining' ? 'feishu_draining' : 'feishu_disabled',
        outcome: 'applied', revision: result.epoch }] };
    },
    async recheck(principal, draft, applied) {
      const row = channelFor(principal, draft);
      const blocked = row.connection_epoch !== applied.revision || (row.status !== 'disabled' && row.status !== 'draining');
      return { verified: !blocked, ...(blocked ? { issue: 'feishu_recheck' } : {}) };
    },
  };
  const reboundChannel: SettingsHandler = {
    binding: enabledChannel.binding,
    async validate(principal, draft) {
      const row = channelFor(principal, draft);
      return { valid: row.status !== 'draining' && row.transport_mode !== 'draining' };
    },
    authorize,
    async apply(principal, draft, proof, beforeWrite) {
      const row = channelFor(principal, draft);
      if (row.config_revision !== proof.base_revision) throw new SettingsApplyBlocked('confirmation_changed');
      const endpoint = createFeishuChannel(db, { domain: draft.domain, connectionId: row.connection_id, now, hub: hub(), encode: encodeHubAnswer });
      if (row.status === 'ready' && row.transport_mode === 'active') {
        // An active connection is drained before it is rebound, so no answer is
        // accepted under the old binding once the new one starts.
        const result = await endpoint.disableTrusted({ accountId: principal.account_id, configRevision: row.config_revision,
          epoch: row.connection_epoch }, { beforeWrite });
        if (result.status === 'draining') {
          return { revision: result.epoch, effects: [{ item: 'feishu_draining', outcome: 'applied', revision: result.epoch }] };
        }
      }
      endpoint.configure();
      return { revision: row.config_revision, effects: [{ item: 'feishu_rebind', outcome: 'applied', revision: row.config_revision }] };
    },
    async recheck(principal, draft) {
      const row = channelFor(principal, draft);
      const verified = row.status === 'needs_binding' || row.status === 'draining';
      return { verified, ...(!verified ? { issue: 'feishu_recheck' } : {}) };
    },
  };

  /** Rotates the credential of an existing connection.
   *
   * The candidate secret is staged by the dedicated credential endpoint and
   * never travels through a setting draft. The rotation drains an active
   * connection first, swaps the credential, and clears the binding so the old
   * pairing and test receipts cannot make the new configuration ready.
   */
  const rotatedChannel: SettingsHandler = {
    binding(principal, draft) {
      const row = channelFor(principal, draft, true);
      const candidate = candidateCredential(draft);
      return { revision: row.config_revision, deviceId: host, identityId: row.connection_id,
        scopeHash: hash([row.credential_version, row.binding_revision, row.channel_incarnation,
          row.connection_epoch, row.app_id, candidate]) };
    },
    async validate(principal, draft) {
      const row = channelFor(principal, draft, true);
      const candidate = candidateCredential(draft);
      // The candidate must still resolve: a staged secret that expired cannot be
      // proven and must not be swapped in.
      const checked = await probeFeishuCandidate(row.app_id, candidate);
      return { valid: checked.ok };
    },
    authorize,
    async apply(principal, draft, proof, beforeWrite, revalidateAuthorization) {
      const row = channelFor(principal, draft, true);
      const candidate = candidateCredential(draft);
      if (row.config_revision !== proof.base_revision) throw new SettingsApplyBlocked('confirmation_changed');
      const probed = await probeFeishuCandidate(row.app_id, candidate);
      if (!probed.ok) throw new SettingsApplyBlocked(probed.reason);
      const endpoint = createFeishuChannel(db, { domain: draft.domain, connectionId: row.connection_id, now, hub: hub(), encode: encodeHubAnswer });
      let drained = false;
      if (row.status === 'ready' && row.transport_mode === 'active') {
        const result = await endpoint.disableTrusted({ accountId: principal.account_id, configRevision: row.config_revision,
          epoch: row.connection_epoch }, { beforeWrite });
        if (result.status === 'draining') {
          return { revision: result.epoch, effects: [{ item: 'feishu_draining', outcome: 'applied', revision: result.epoch }] };
        }
        drained = true;
      }
      // The drain moved the connection epoch the confirmation was bound to, so the binding check in
      // beforeWrite() can no longer match; authority is revalidated instead of the stale binding.
      const stamped = drained && revalidateAuthorization ? revalidateAuthorization() : beforeWrite();
      const current = channelFor(principal, draft, true);
      if (current.config_revision !== row.config_revision || current.credential_version !== row.credential_version) {
        throw new SettingsApplyBlocked('confirmation_changed');
      }
      const storedCredentialRef = feishuProbe ? persistFeishuCredential(candidate) : candidate;
      const nextTenantKey = probed.tenantKey ?? current.tenant_key;
      const nextReasonCode = feishuProbe ? null : 'CREDENTIAL_ROTATED';
      const next = current.config_revision + 1;
      // The drain already fenced the old permits with its own epoch; without one the
      // rotation has to move the epoch itself so the old permits stop counting.
      const epoch = drained ? current.connection_epoch : current.connection_epoch + 1;
      const updated = db.prepare(`UPDATE channel_connections SET credential_ref=?, tenant_key=?, credential_version=?, config_revision=?,
        binding_revision=?, channel_incarnation=?, connection_epoch=?, status='needs_binding', transport_mode='probe',
        reason_code=?, current_pairing_id=NULL, current_test_id=NULL, owner_open_id=NULL, chat_id=NULL,
        cutoff_seq=NULL, updated_at=? WHERE connection_id=? AND config_revision=? AND credential_version=?`).run(
        storedCredentialRef, nextTenantKey, current.credential_version + 1, next, current.binding_revision + 1, current.channel_incarnation + 1,
        epoch, nextReasonCode, stamped, current.connection_id, current.config_revision, current.credential_version);
      if (updated.changes !== 1) throw new SettingsApplyBlocked('confirmation_changed');
      db.prepare(`INSERT INTO channel_receipts(receipt_id,connection_id,kind,status,created_at) VALUES (?,?,'rotate','applied',?)`)
        .run(`ch_${hash([current.connection_id, 'rotate', next]).slice(0, 16)}`, current.connection_id, stamped);
      return { revision: next, effects: [{ item: 'feishu_credential', outcome: 'applied', revision: next }] };
    },
    async recheck(principal, draft, applied) {
      const row = channelFor(principal, draft, true);
      const verified = row.config_revision === applied.revision && row.status === 'needs_binding'
        && (!feishuProbe || (row.tenant_key !== 'pending-tenant' && row.reason_code !== 'NATIVE_PROBE_REQUIRED'
          && hasFeishuSecret(row.credential_ref)));
      return { verified, ...(!verified ? { issue: 'feishu_recheck' } : {}) };
    },
  };
  const configuredChannel: SettingsHandler = {
    binding(principal, draft) {
      const input = channelConfiguration(draft);
      const row = existingChannel(principal, draft);
      return { revision: row?.config_revision ?? 0, deviceId: host,
        identityId: row?.connection_id ?? input.app_id,
        scopeHash: hash([input.app_id, input.credential_ref, row?.credential_version ?? 0, row?.binding_revision ?? 0,
          row?.channel_incarnation ?? 0, row?.connection_epoch ?? 0, row?.status ?? 'not_configured']) };
    },
    async validate(principal, draft) {
      const input = channelConfiguration(draft);
      const checked = await probeFeishuCandidate(input.app_id, input.credential_ref);
      if (!checked.ok) return { valid: false };
      existingChannel(principal, draft);
      return { valid: true };
    },
    authorize,
    async apply(principal, draft, proof, beforeWrite) {
      const input = channelConfiguration(draft);
      const row = existingChannel(principal, draft);
      if ((row?.config_revision ?? 0) !== proof.base_revision) throw new SettingsApplyBlocked('confirmation_changed');
      const probed = await probeFeishuCandidate(input.app_id, input.credential_ref);
      if (!probed.ok) throw new SettingsApplyBlocked(probed.reason);
      const stamped = beforeWrite();
      const current = existingChannel(principal, draft);
      if ((current?.config_revision ?? 0) !== proof.base_revision) throw new SettingsApplyBlocked('confirmation_changed');
      const storedCredentialRef = feishuProbe ? persistFeishuCredential(input.credential_ref) : input.credential_ref;
      if (!current) {
        const connectionId = feishuConnectionId(principal.account_id);
        const tenantKey = probed.tenantKey ?? 'pending-tenant';
        const reasonCode = feishuProbe ? null : 'NATIVE_PROBE_REQUIRED';
        db.prepare(`INSERT INTO channel_connections (
          connection_id, account_id, data_domain, app_id, tenant_key, credential_ref, credential_version,
          config_revision, channel_incarnation, connection_epoch, binding_revision, current_pairing_id, current_test_id,
          owner_open_id, chat_id, status, transport_mode, reason_code, cutoff_seq, schema_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 1, 1, NULL, NULL, NULL, NULL,
          'needs_binding', 'probe', ?, NULL, '1.0', ?, ?)`).run(
          connectionId, principal.account_id, draft.domain, input.app_id, tenantKey, storedCredentialRef, reasonCode, stamped, stamped,
        );
        db.prepare('INSERT INTO channel_receipts(receipt_id,connection_id,kind,status,created_at) VALUES (?,?,?,?,?)')
          .run(`ch_${hash([connectionId, 'configure', 1]).slice(0, 16)}`, connectionId, 'configure', 'applied', stamped);
        return { revision: 1, effects: [{ item: 'feishu_connection', outcome: 'applied', revision: 1 }] };
      }
      const next = current.config_revision + 1;
      const nextTenantKey = probed.tenantKey ?? current.tenant_key;
      const nextReasonCode = feishuProbe ? null : 'CONNECTION_CONFIGURED';
      // The old binding and the old permits are cleared with the new
      // configuration, so a stale pairing or test cannot make it ready.
      const epoch = current.connection_epoch + 1;
      const updated = db.prepare(`UPDATE channel_connections SET credential_ref=?, tenant_key=?, credential_version=?, config_revision=?,
        binding_revision=?, channel_incarnation=?, connection_epoch=?, status='needs_binding', transport_mode='probe',
        app_id=?, reason_code=?, current_pairing_id=NULL, current_test_id=NULL, owner_open_id=NULL,
        chat_id=NULL, cutoff_seq=NULL, updated_at=? WHERE connection_id=? AND config_revision=? AND credential_version=?`).run(
        storedCredentialRef, nextTenantKey, current.credential_version + 1, next, current.binding_revision + 1, current.channel_incarnation + 1,
        epoch, input.app_id, nextReasonCode, stamped, current.connection_id, current.config_revision, current.credential_version);
      if (updated.changes !== 1) throw new SettingsApplyBlocked('confirmation_changed');
      db.prepare(`INSERT INTO channel_receipts(receipt_id,connection_id,kind,status,created_at) VALUES (?,?,'configure','applied',?)`)
        .run(`ch_${hash([current.connection_id, 'configure', next]).slice(0, 16)}`, current.connection_id, stamped);
      return { revision: next, effects: [{ item: 'feishu_connection', outcome: 'applied', revision: next }] };
    },
    async recheck(principal, draft, applied) {
      const input = channelConfiguration(draft);
      const row = existingChannel(principal, draft);
      const credentialVerified = feishuProbe
        ? !!row && row.tenant_key !== 'pending-tenant' && row.reason_code !== 'NATIVE_PROBE_REQUIRED'
          && hasFeishuSecret(row.credential_ref)
        : row?.credential_ref === input.credential_ref;
      const verified = !!row && row.config_revision === applied.revision && row.status === 'needs_binding'
        && row.app_id === input.app_id && credentialVerified;
      return { verified, ...(!verified ? { issue: 'feishu_recheck' } : {}) };
    },
  };
  // Repointing the root is supported by the loopback desk. Enrolled installations keep host-managed roots.
  return { connect_vault: existingVault, ...(options.localControlTrust ? { change_vault: changedVault } : {}),
    enable_feishu: enabledChannel, disable_feishu: disabledChannel,
    rebind_feishu: reboundChannel, rotate_feishu_credential: rotatedChannel, set_feishu_connection: configuredChannel };
}

function denied(): never {
  throw new ApiError(403, 'FORBIDDEN', { reason: 'settings_target' });
}

/** Reads the staged candidate credential reference out of a draft.
 *
 * The secret itself never travels through a setting draft; only the reference
 * the dedicated credential endpoint handed back does.
 */
function candidateCredential(draft: SettingsDraft): string {
  const input = draft.input;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 ||
      typeof (input as { credential_ref?: unknown }).credential_ref !== 'string') {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'settings_draft' });
  }
  const reference = (input as { credential_ref: string }).credential_ref;
  if (!/^cred_[A-Za-z0-9_-]+$/u.test(reference)) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'settings_draft' });
  return reference;
}

type ChannelConfiguration = { app_id: string; credential_ref: string };

/** The configuration of a bot travels with the draft; the secret never does. */
function channelConfiguration(draft: SettingsDraft): ChannelConfiguration {
  const input = draft.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'settings_draft' });
  }
  const record = input as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || typeof record.app_id !== 'string' || !record.app_id.trim() ||
      record.app_id.length > 200 || typeof record.credential_ref !== 'string' || !record.credential_ref.trim()) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'settings_draft' });
  }
  const reference = record.credential_ref;
  if (!/^cred_[A-Za-z0-9_-]+$/u.test(reference)) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'settings_draft' });
  return { app_id: record.app_id.trim(), credential_ref: reference };
}
