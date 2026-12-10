import { expect, test, vi } from 'vitest';
import { ApiClient } from '../../apps/web/src/api/client.js';

test('reads the Markdown directory and sends a path or null to change it', async () => {
  const settings = { directory: '/tmp/notes', configured_directory: '/tmp/notes', editable: true, available: true };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(settings));
  const api = new ApiClient(fetcher);

  await expect(api.readWorkspaceSettings()).resolves.toEqual(settings);
  expect(fetcher).toHaveBeenNthCalledWith(1, '/api/v1/setup/workspace', expect.objectContaining({ method: 'GET' }));

  await api.saveWorkspaceSettings({ directory: settings.directory });
  await api.saveWorkspaceSettings({ directory: null });
  for (const [index, directory] of [settings.directory, null].entries()) {
    expect(fetcher).toHaveBeenNthCalledWith(index + 2, '/api/v1/setup/workspace', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ directory }),
    }));
  }
});

test('forwards directory preconditions and a create-only hash', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}));
  const api = new ApiClient(fetcher);
  const path = 'knowledge/topic & notes.md';
  const workspaceDir = '/tmp/Markdown 笔记';
  const workspaceIdentity = 'opaque-directory-id';
  const binding = { workspace_dir: workspaceDir, workspace_identity: workspaceIdentity };
  const input = { path, content: '# Notes', expected_sha256: null, ...binding };

  await api.readWorkspaceDoc(path, { workspaceDir, workspaceIdentity });
  await api.saveWorkspaceDoc(input);
  await api.deleteWorkspaceDoc(path, 'old-hash', { workspaceDir, workspaceIdentity });

  const [read, save, remove] = fetcher.mock.calls;
  const query = (target: URL | Request | string) => new URL(String(target), 'http://localhost').searchParams;
  expect(Object.fromEntries(query(read[0]))).toEqual({ path, ...binding });
  expect(JSON.parse(String(save[1]?.body))).toEqual(input);
  expect(Object.fromEntries(query(remove[0]))).toEqual({ path, expected_sha256: 'old-hash', ...binding });
});

test('preserves the status of a hardened service without workspace settings', async () => {
  const api = new ApiClient(async () => new Response('404 Not Found', { status: 404 }));

  await expect(api.readWorkspaceSettings()).rejects.toMatchObject({ status: 404 });
});

test.each([
  [409, 'WORKSPACE_DIRECTORY_CHANGED'],
  [409, 'WORKSPACE_DOC_CONFLICT'],
  [503, 'WORKSPACE_DIRECTORY_UNAVAILABLE'],
] as const)('preserves workspace error %s %s for the editor', async (status, code) => {
  const api = new ApiClient(async () => Response.json({ code, params: {}, retryable: false, correlation_id: 'test' }, { status }));

  await expect(api.saveWorkspaceDoc({ path: 'knowledge/note.md', content: 'draft' })).rejects.toMatchObject({ status, code });
});
