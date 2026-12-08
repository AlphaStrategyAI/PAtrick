export type BuildMacosAppArgs = {
  outDir: string;
  version: string;
  arch: string;
  bundleRuntime: boolean;
  standalone: boolean;
  includeNodeModules: boolean;
  nodeBin: string;
  createDmg: boolean;
  adHocSign: boolean;
  skipCompile: boolean;
  help: boolean;
};

export type BuildMacosAppOptions = {
  outDir?: string;
  version?: string;
  arch?: string;
  repoRoot?: string;
  bundleRuntime?: boolean;
  standalone?: boolean;
  includeNodeModules?: boolean;
  nodeBin?: string;
  createDmg?: boolean;
  adHocSign?: boolean;
  skipCompile?: boolean;
};

export type BuildMacosAppResult = {
  appPath: string;
  executablePath: string;
  infoPlistPath: string;
  compiled: boolean;
  runtimeBundled: boolean;
  dmgPath: string | null;
  dmgSha256: string | null;
};

export function parseBuildMacosAppArgs(argv?: string[]): BuildMacosAppArgs;
export function buildInfoPlist(options?: {
  version?: string;
  bundleId?: string;
  executableName?: string;
  displayName?: string;
  minimumSystemVersion?: string;
}): string;
export function buildMacosApp(options?: BuildMacosAppOptions): BuildMacosAppResult;
