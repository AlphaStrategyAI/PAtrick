import type { Hono } from 'hono';
import { requireSession } from '../auth.js';
import { ApiError } from '../errors.js';
import type { LocalWorkspaceSettings } from '../local-workspace.js';
import { assertWriteOrigin, handle, readJson, requirePermission } from './http.js';

export function mountWorkspaceSettingsRoutes(app: Hono, settings: LocalWorkspaceSettings, onChanged: () => void): void {
  app.get('/api/v1/setup/workspace', (c) => handle(c, async () => {
    const principal = await requireSession(c.req.raw);
    return c.json(settings.snapshot(principal.operations.includes('owner')));
  }));

  app.put('/api/v1/setup/workspace', (c) => handle(c, async () => {
    await requirePermission(c.req.raw, 'owner');
    assertWriteOrigin(c.req.raw);
    const body = await readJson(c.req.raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'body' });
    }
    const { directory } = body as Record<string, unknown>;
    if (directory !== null && (typeof directory !== 'string' || directory.includes('\0'))) {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'directory' });
    }
    const updated = settings.setDirectory(directory);
    onChanged();
    return c.json(updated);
  }));
}
