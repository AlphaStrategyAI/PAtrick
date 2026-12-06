import type { Hono } from 'hono';
import type { SqliteDatabase } from '@patrick/storage';
import { requireSession } from '../auth.js';
import { ApiError } from '../errors.js';
import { summarizeSpendLogs } from '../local-engine.js';
import { handle } from './http.js';

export function mountSpendRoutes(app: Hono, ready: () => { db: SqliteDatabase }): void {
  app.get('/api/v1/spend', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    const { db } = ready();
    const rawLimit = new URL(c.req.url).searchParams.get('limit');
    let limit = 50;
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^[1-9][0-9]{0,2}$/.test(rawLimit)) {
        throw new ApiError(422, 'UNPROCESSABLE', { reason: 'limit' });
      }
      const parsed = Number(rawLimit);
      if (parsed < 1 || parsed > 200) {
        throw new ApiError(422, 'UNPROCESSABLE', { reason: 'limit' });
      }
      limit = parsed;
    }
    return c.json(summarizeSpendLogs(db, { limit }));
  }));
}
