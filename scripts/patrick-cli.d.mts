export interface PatrickRuntimeMetadata {
  pid: number;
  url: string;
  origin?: string;
  host?: string;
  port: number;
  dataDir: string;
  startedAt?: string;
}

export interface ParsedPatrickCliArgs {
  /** Command name, including `repair`; unrecognized names are left for CLI dispatch to reject. */
  command: string;
  rawArgs: string[];
  background?: boolean;
  noOpen?: boolean;
  open?: boolean;
  setupPage?: boolean;
  noAutoInstall?: boolean;
  json?: boolean;
  print?: boolean;
  install?: boolean;
  uninstall?: boolean;
  noLoad?: boolean;
  host?: string;
  port?: string;
  dataDir?: string;
}

export declare function defaultDataDir(env?: NodeJS.ProcessEnv): string;
export declare function runtimeMetadataPath(dataDir?: string): string;
export declare function readRuntimeMetadata(dataDir?: string): PatrickRuntimeMetadata | null;
export declare function writeRuntimeMetadata(dataDir: string, metadata: PatrickRuntimeMetadata): string;
export declare function removeRuntimeMetadata(dataDir: string, expectedPid?: number): void;
export declare function isPidAlive(pid: number): boolean;
export declare function findAvailablePort(host: string, preferredPort: number, maxOffset?: number): Promise<number>;
export declare function resolveOpenBrowserCommand(url: string, platform?: NodeJS.Platform): { command: string; args: string[] };
export declare function openBrowserDetached(url: string, platform?: NodeJS.Platform): boolean;
export declare function buildLinuxSystemdUnit(options?: {
  root?: string;
  nodeBinary?: string;
  host?: string;
  port?: string;
  dataDir?: string;
}): string;
export declare function detectNeedsSetup(baseUrl: string, origin?: string): Promise<boolean>;
export declare function waitForHealth(baseUrl: string, timeoutMs?: number): Promise<boolean>;
export declare function parsePatrickCliArgs(argv?: string[]): ParsedPatrickCliArgs;
export declare function runPatrickCli(argv?: string[], env?: NodeJS.ProcessEnv): Promise<number>;
