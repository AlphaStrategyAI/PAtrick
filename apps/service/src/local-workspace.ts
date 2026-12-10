import { mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { createMarkdownWorkspaceStore, WorkspaceDirectoryUnavailableError, WorkspaceDocPathError, type SqliteDatabase } from '@patrick/storage';
import { ApiError } from './errors.js';

const SETTING_KEY = 'markdown_workspace_directory';

function containsPath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function isProtectedDirectory(path: string, dataRoot: string, defaultPath: string): boolean {
  return path === parse(path).root || containsPath(path, dataRoot)
    || (containsPath(dataRoot, path) && !containsPath(defaultPath, path));
}

function resolveDefaultDirectory(defaultPath: string, dataRoot: string): string {
  try {
    const existing = realpathSync.native(defaultPath);
    if (!isProtectedDirectory(existing, dataRoot, defaultPath)) return existing;
  } catch { /* Missing or unavailable. The store can check the default path again later. */ }
  return defaultPath;
}

function resolveStartupDirectory(path: string): string {
  // Normalize existing ancestors even if the last segment is on an offline volume.
  try { return realpathSync.native(path); }
  catch {
    const parent = dirname(path);
    return parent === path ? path : join(resolveStartupDirectory(parent), basename(path));
  }
}

function createDefaultDirectory(directory: string): void {
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function readConfiguredDirectory(db: SqliteDatabase): string | null {
  const row = db.prepare('SELECT value_json FROM local_runtime_settings WHERE setting_key = ?').get(SETTING_KEY) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const path: unknown = JSON.parse(row.value_json);
    return typeof path === 'string' && isAbsolute(path) && !path.includes('\0') ? path : null;
  } catch { return null; }
}

export function createLocalWorkspaceSettings(options: {
  db: SqliteDatabase;
  dataDir: string;
  startupDirectory?: string;
  now: () => Date;
}) {
  const { db, now } = options;
  const dataRoot = realpathSync.native(options.dataDir);
  const defaultDirectory = join(resolve(options.dataDir), 'workspace');
  const defaultPath = join(dataRoot, 'workspace');
  const defaultRoot = resolveDefaultDirectory(defaultPath, dataRoot);
  const startupDirectory = options.startupDirectory === undefined ? undefined : resolve(options.startupDirectory);
  let configuredDirectory = readConfiguredDirectory(db);
  try {
    if (startupDirectory !== undefined) {
      // Operator-supplied directories can be initialized once at launch.
      mkdirSync(startupDirectory, { recursive: true, mode: 0o700 });
    } else if (configuredDirectory === null && defaultRoot === defaultPath) {
      createDefaultDirectory(defaultPath);
    }
  } catch { /* The settings route will report the directory as unavailable. */ }
  const startupRoot = startupDirectory === undefined ? undefined : resolveStartupDirectory(startupDirectory);
  const realDirectory = startupRoot ?? configuredDirectory ?? defaultRoot;

  const workspace = createMarkdownWorkspaceStore({
    db, now, workspaceDir: startupRoot ?? configuredDirectory ?? defaultDirectory, workspaceRealDir: realDirectory,
  });

  function snapshot(canEdit: boolean) {
    return {
      directory: workspace.workspaceDir,
      configured_directory: configuredDirectory,
      editable: startupRoot === undefined && canEdit,
      available: workspace.available,
    };
  }

  function selectDirectory(directory: string): string {
    if (!isAbsolute(directory)) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'directory_not_absolute' });
    const root = realpathSync.native(directory);
    if (isProtectedDirectory(root, dataRoot, defaultPath)) {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'directory_protected' });
    }
    return root;
  }

  function setDirectory(directory: string | null) {
    if (startupRoot !== undefined) throw new ApiError(409, 'CONFLICT', { reason: 'directory_managed_by_startup' });
    try {
      const selected = directory === null ? null : selectDirectory(directory);
      const targetRoot = selected ?? resolveDefaultDirectory(defaultPath, dataRoot);
      if (selected === null && targetRoot === defaultPath) createDefaultDirectory(defaultPath);
      const stamp = now().toISOString();
      workspace.switchDirectory(selected ?? defaultDirectory, {
        realDirectory: targetRoot,
        persist: () => {
          if (selected === null) {
            db.prepare('DELETE FROM local_runtime_settings WHERE setting_key = ?').run(SETTING_KEY);
          } else {
            db.prepare(`INSERT INTO local_runtime_settings (setting_key, value_json, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
              .run(SETTING_KEY, JSON.stringify(selected), stamp);
          }
        },
      });
      configuredDirectory = selected;
      return snapshot(true);
    } catch (error) {
      if (error instanceof WorkspaceDirectoryUnavailableError || error instanceof WorkspaceDocPathError
        || (error instanceof Error && 'errno' in error)) {
        throw new ApiError(422, 'UNPROCESSABLE', { reason: 'directory_unavailable' });
      }
      throw error;
    }
  }

  return { workspace, snapshot, setDirectory };
}

export type LocalWorkspaceSettings = ReturnType<typeof createLocalWorkspaceSettings>;
