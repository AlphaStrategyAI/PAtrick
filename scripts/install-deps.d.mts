export interface ParsedInstallDepsOptions {
  checkOnly: boolean;
  dataDir: string | undefined;
  skipNpm: boolean;
  skipWebBuild: boolean;
  skipHub: boolean;
  rebuild: boolean;
  repair: boolean;
  withCli: string[];
  withFeishu: boolean;
  offline: boolean;
  hubSource: string | undefined;
  hubTarballUrl: string | undefined;
  hubRepoUrl: string | undefined;
  json: boolean;
  quietOnOk: boolean;
  help: boolean;
}

export interface InstallDepsCheckResult {
  level: 'ok' | 'warn' | 'fail' | 'info';
  name: string;
  detail: string;
}

export interface EnsureHubResult {
  ok: boolean;
  status: string;
  source: string;
  commit: string;
  method?: string;
  error?: string;
}

export interface EnsureToolsResult {
  ok: boolean;
  toolsDir: string;
  toolsBin: string;
  results: InstallDepsCheckResult[];
}

export interface RunDependencyInstallSummary {
  ok: boolean;
  checkOnly: boolean;
  dataDir: string;
  toolsBin: string;
  hubSource: string | null;
  results: InstallDepsCheckResult[];
}

export const CLOUD_SYNC_ADVICE: string;
export function detectCloudSyncPath(targetPath: string): boolean;
export function resolveWebIndex(repoRoot: string, env?: NodeJS.ProcessEnv): string;
export function inspectWorkspaceDeps(repoRoot: string, options?: { needWebBuild?: boolean }): {
  ok: boolean;
  problems: string[];
  viteBinPath: string | null;
};
export function reportDependencyProblems(summary: RunDependencyInstallSummary): void;
export function resolveManagedToolsBin(dataDir: string): string;
export function parseInstallDepsArgs(argv?: string[]): ParsedInstallDepsOptions;
export function verifyAutoloopHubDirectory(
  dir: string,
  hub: { files?: Record<string, string> },
): { ok: boolean; problems: string[] };
export function ensurePinnedAutoloopHub(options?: {
  repoRoot?: string;
  dataDir?: string;
  checkOnly?: boolean;
  offline?: boolean;
  rebuild?: boolean;
  hubSource?: string;
  hubTarballUrl?: string;
  hubRepoUrl?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<EnsureHubResult>;
export function ensureManagedToolPackages(options?: {
  repoRoot?: string;
  dataDir?: string;
  checkOnly?: boolean;
  offline?: boolean;
  rebuild?: boolean;
  withCli?: string[];
  withFeishu?: boolean;
  packageSpecOverrides?: Partial<Record<'codex' | 'dsh' | 'feishu', string>>;
  captureOutput?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<EnsureToolsResult>;
export function runDependencyInstall(options?: {
  repoRoot?: string;
  dataDir?: string;
  checkOnly?: boolean;
  skipNpm?: boolean;
  skipWebBuild?: boolean;
  skipHub?: boolean;
  rebuild?: boolean;
  repair?: boolean;
  forceWorkspaceInstall?: boolean;
  forceWebBuild?: boolean;
  requireLegacySqlite?: boolean;
  withCli?: string[];
  withFeishu?: boolean;
  offline?: boolean;
  hubSource?: string;
  hubTarballUrl?: string;
  hubRepoUrl?: string;
  json?: boolean;
  quietOnOk?: boolean;
  captureOutput?: boolean;
  packageSpecOverrides?: Partial<Record<'codex' | 'dsh' | 'feishu', string>>;
  env?: NodeJS.ProcessEnv;
}): Promise<RunDependencyInstallSummary>;
