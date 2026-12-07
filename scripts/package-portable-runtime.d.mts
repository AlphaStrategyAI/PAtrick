export interface PortablePackageResult {
  ok: boolean;
  archiveName: string;
  archivePath: string;
  shaPath: string;
  sha256: string;
  sizeBytes: number;
  includeNodeModules: boolean;
}

export declare function parsePackPortableArgs(argv?: string[]): {
  outDir: string;
  version: string;
  platformTag: string;
  includeNodeModules: boolean;
  skipWebBuild: boolean;
  help: boolean;
};

export declare function stagePortableRuntimeTree(options?: {
  repoRoot?: string;
  stageDir: string;
  includeNodeModules?: boolean;
}): void;

export declare function packagePortableRuntime(options?: {
  repoRoot?: string;
  outDir?: string;
  version?: string;
  platformTag?: string;
  includeNodeModules?: boolean;
  skipWebBuild?: boolean;
  allowMissingWebDist?: boolean;
}): PortablePackageResult;
