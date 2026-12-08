export interface BuildStandaloneOptions {
  repoRoot?: string;
  outputDir?: string;
  stageDir?: string;
  version?: string;
  skipWebBuild?: boolean;
  stageOnly?: boolean;
  dryRun?: boolean;
}

export interface BuildStandaloneArgs {
  repoRoot: string;
  outputDir: string;
  stageDir: string | undefined;
  version: string;
  skipWebBuild: boolean;
  stageOnly: boolean;
  dryRun: boolean;
  help: boolean;
}

export interface StageStandaloneOptions {
  repoRoot?: string;
  stageDir: string;
  version?: string;
  skipWebBuild?: boolean;
}

export interface StandaloneInventory {
  version: string;
  externals: string[];
  files: { path: string; sizeBytes: number }[];
  fileCount: number;
  totalBytes: number;
}

export interface StandaloneStage extends StandaloneInventory {
  stageDir: string;
}

export interface StandaloneManifest extends StandaloneInventory {
  format: 'patrick-standalone';
  tarball: string;
  sha256: string;
  builtAt: string;
}

export type StandaloneBuildResult =
  | { ok: true; dryRun: true; version: string; outputDir: string; stageOnly: boolean;
    stageDir: string | undefined; archivePath: string | undefined }
  | ({ ok: true; stageOnly: true } & StandaloneStage)
  | ({ ok: true; stageOnly: false; archivePath: string; shaPath: string; manifestPath: string } & StandaloneManifest);

export function parseBuildStandaloneArgs(argv?: string[], env?: NodeJS.ProcessEnv, repoRoot?: string): BuildStandaloneArgs;
export function stageStandaloneRuntimeTree(options: StageStandaloneOptions): Promise<StandaloneStage>;
export function buildStandaloneBundle(options?: BuildStandaloneOptions): Promise<StandaloneBuildResult>;
