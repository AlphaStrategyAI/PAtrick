import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { deploymentPaths, deploymentRole } from '../../deploy/lib/deployment-templates.mjs';
import type { EmittedReleaseExpectation, ExclusiveRuntimeStaging } from '../../deploy/lib/emitted-release.mjs';
import { canonicalize, sha256 } from '../../deploy/lib/release.mjs';
import { inspectEmittedRuntimeMaterial, packEmittedRuntimeCandidate, prepareEmittedRuntimeCandidate } from '../../scripts/pack-runtime.mjs';

const root = resolve(import.meta.dirname, '../..');
const bytes = (value: unknown) => Buffer.from(canonicalize(value));
const entries = ['cli', 'composition', 'service', 'worker'].map(name => 'runtime/' + name + '.mjs');
const ids = ['relocated-node-import', 'service-cli-drain', 'sqlite-migrate-reopen', 'worker-role-readback'];

// Portable format/authority fixture. None of the material or scenario labels
// here represent execution. Only the native suite above measures target behavior.
export async function offlineEmittedMaterial(dir: string, arch: 'arm64' | 'x64', profile?: 'deployment-complete',
  kit: 'complete' | 'partial' | 'changed' | 'unknown-path' | 'missing' | undefined = profile && 'complete',
  overrides?: { schemaVersion?: number; runtimeModules?: Record<string, string>; extraFiles?: Array<{ path: string; role: string; data: Buffer }> }) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const port: ExclusiveRuntimeStaging = {withExclusiveReadRoot: work => work(dir)};
  const tree = join(dir,'tree');
  const files: Array<{path:string;role:string;mode:string;bytes:number;sha256:string}> = [];
  async function put(path:string, role:string, data:Buffer, mode=0o644) {
    await mkdir(dirname(join(tree,path)),{recursive:true,mode:0o700});
    await writeFile(join(tree,path),data,{mode});
    files.push({path,role,mode:'100'+mode.toString(8),bytes:data.length,sha256:sha256(data)});
  }
  const fixtureCode = Buffer.from('throw Error("offline fixture was executed");');
  const sourceLock = JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
  const packages = ['better-sqlite3','bindings','file-uri-to-path'].map(name=>({name,version:sourceLock.packages['node_modules/'+name].version as string}));
  for (const [index,{name,version}] of packages.entries()) {
    const prefix = 'node_modules/'+name+'/';
    await put(prefix+'package.json','runtime-package-metadata',bytes({name,version,main:['lib/index.js','./bindings.js','index.js'][index],
      dependencies:sourceLock.packages['node_modules/'+name].dependencies ?? {}}));
    await put(prefix+(name==='bindings'?'LICENSE.md':'LICENSE'),'runtime-package-license',Buffer.from('fixture only'));
  }
  const sqliteFiles = ['database','index','sqlite-error','util',...['aggregate','backup','function','inspect','pragma','serialize','table','transaction','wrappers'].map(name=>'methods/'+name)];
  for (const name of [...sqliteFiles.map(name=>'better-sqlite3/lib/'+name+'.js'),'bindings/bindings.js','file-uri-to-path/index.js']) {
    await put('node_modules/'+name,'runtime-package-code',fixtureCode);
  }
  const runtimeModules = {
    ...Object.fromEntries(entries.map(path => [path, 'import { fake } from "./chunk-TEST.mjs";'])),
    'runtime/chunk-TEST.mjs': fixtureCode.toString(),
    ...overrides?.runtimeModules,
  };
  for (const [path, code] of Object.entries(runtimeModules)) {
    await put(path, entries.includes(path) ? 'runtime-entry' : 'runtime-shared-chunk', Buffer.from(code));
  }
  const sql = Buffer.from('select 1;');
  await put('migrations/0001_fixture.sql','storage-migration',sql);
  await put('migrations/manifest.json','storage-migration-manifest',bytes([{file:'0001_fixture.sql',sha256:sha256(sql)}]));
  await put('web/index.html','web-entry',Buffer.from('<script src="/assets/test.js"></script><link href="/assets/test.css">'));
  await put('web/assets/test.js','web-asset',fixtureCode);
  await put('web/assets/test.css','web-asset',Buffer.from('body{}'));
  const schemaVersion = overrides?.schemaVersion ?? (profile ? 6 : 1);
  if (profile) {
    for (const path of [deploymentPaths.caddy, deploymentPaths.service, deploymentPaths.hub, deploymentPaths.worker]) {
      await put(path, deploymentRole(path)!, await readFile(join(root, path)));
    }
  }
  for (const extra of overrides?.extraFiles ?? []) {
    await put(extra.path, extra.role, extra.data);
  }
  if (kit && kit !== 'missing') {
    const prefix = 'assets/vault-kit/';
    const manifest = await readFile(join(root, prefix, 'manifest.json'));
    await put(prefix + 'manifest.json', 'vault-kit-manifest', manifest);
    const { files: kitFiles } = JSON.parse(manifest.toString()) as { files: Array<{ source: string }> };
    for (const { source } of kit === 'partial' ? kitFiles.slice(1) : kitFiles) {
      const path = prefix + source;
      const data = await readFile(join(root, path));
      await put(path, 'vault-kit-asset', kit === 'changed' && source === kitFiles[0].source ? Buffer.concat([data, Buffer.from('\n')]) : data);
    }
    if (kit === 'unknown-path') await put(prefix + '未列出.md', 'vault-kit-asset', fixtureCode);
  }
  const binary = Buffer.alloc(32);
  binary.writeUInt32LE(0xfeedfacf);
  binary.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007,4);
  const nativePath = 'node_modules/better-sqlite3/build/Release/better_sqlite3.node';
  await put(nativePath,'native-addon',binary,0o755);
  const lock = bytes(sourceLock), lockPath = join(dir,'lock.json');
  await writeFile(lockPath,lock);
  const source = {kind:profile ? 'commit' as const : 'pinned-snapshot' as const, commit:'1'.repeat(40),snapshotSha256:sha256(fixtureCode),lockSha256:sha256(lock)};
  const observed = {platform:'darwin',arch,node:'v1.0.0',modules:'1',npm:'1.0.0'};
  const tools = {esbuild:'0.28.2',vite:'7.3.8'};
  const native = {path:nativePath,sha256:sha256(binary),bytes:binary.length,format:'mach-o',architecture:arch,observedArchitecture:arch,
    observedNode:observed.node,observedModules:observed.modules,observedLoad:true,sqlite:'1.0.0'};
  files.sort((left,right)=>left.path<right.path?-1:left.path>right.path?1:0);
  const inventory = bytes({schemaVersion,...(profile && { profile }),materialKind:'emitted-runtime-materials',source,tools,observed,packages,native,files});
  await mkdir(join(tree,'metadata'));
  await writeFile(join(tree,'metadata/runtime-materials.json'),inventory);
  const measure = {path:'/synthetic/tool',sha256:sha256(fixtureCode),bytes:fixtureCode.length};
  const inv = {path:'/synthetic/inventory',sha256:sha256(inventory),bytes:inventory.length};
  const totals: Record<string,{files:number;bytes:number}> = {};
  for (const row of files) { totals[row.role] ??= {files:0,bytes:0}; totals[row.role].files++; totals[row.role].bytes+=row.bytes; }
  const toolchain = bytes({source,observed,packages,inventory:inv,repeatInventory:inv,node:measure,npm:{...measure,version:observed.npm},
    git:{path:'/synthetic/git',version:'git version 1.0'},esbuild:{...measure,version:tools.esbuild},esbuildBinary:measure,vite:{...measure,version:tools.vite},
    viteEsbuild:{...measure,version:sourceLock.packages['node_modules/esbuild'].version},viteRollup:{...measure,version:sourceLock.packages['node_modules/rollup'].version},
    totals,largestRecord:files.reduce((left,right)=>left.bytes>=right.bytes?left:right),native:{...native,fileMode:'755',binaryDescription:'synthetic Mach-O '+(arch === 'arm64' ? arch : 'x86_64')},
    packageFiles:files.filter(file=>file.path.startsWith('node_modules/')),runtimeFiles:files.filter(file=>file.path.startsWith('runtime/'))});
  const toolPath = join(dir,'tools.json');
  await writeFile(toolPath,toolchain);
  const input = {staging:port,artifactRoot:tree,version:sourceLock.version as string,target:{os:'darwin' as const,arch}, ...(profile && { profile }),
    schema:{min:1,max:1},expectedSource:source,expectedInventorySha256:inv.sha256,lockPath,toolchain:{path:toolPath,sha256:sha256(toolchain)}};
  const identity = await inspectEmittedRuntimeMaterial(input);
  const logs = await Promise.all(ids.map(async id=>{
    const path=join(dir,id+'.log'), data=Buffer.from('synthetic contract fixture only '+id);
    await writeFile(path,data);
    return {id,path,sha256:sha256(data)};
  }));
  const report = bytes({format:'patrick-emitted-runtime-execution-v1',materialSha256:identity.materialSha256,inventorySha256:inv.sha256,
    toolchainSha256:input.toolchain.sha256,nativeSha256:native.sha256,native,observed,entries,scenarios:logs.map(log=>({
      id:log.id,argv:['synthetic-format-fixture'],cwd:'/synthetic',startedUtc:'2000-01-01T00:00:00.000Z',endedUtc:'2000-01-01T00:00:00.000Z',
      exitCode:0,status:'passed',evidenceSha256:log.sha256}))});
  const reportPath = join(dir,'execution.json');
  await writeFile(reportPath,report);
  return { input, evidence: { report: { path: reportPath, sha256: sha256(report) }, logs }, identity, port };
}

export async function offlineSignedFixture(...args: Parameters<typeof offlineEmittedMaterial>) {
  const { input, evidence, identity, port } = await offlineEmittedMaterial(...args);
  const ready = await prepareEmittedRuntimeCandidate({ ...input, expectedMaterialSha256: identity.materialSha256, evidence });
  const keys = generateKeyPairSync('ed25519');
  const path = join(args[0], 'signed');
  const signature = sign(null, Buffer.from(ready.signingManifestBase64, 'base64'), keys.privateKey).toString('base64');
  const signed = await packEmittedRuntimeCandidate(ready, { signatures: [{ keyId: 'fixture', signature }],
    outputStaging: port, outputPath: path });
  const expected: EmittedReleaseExpectation = { version: input.version, source: input.expectedSource, target: input.target,
    schema: input.schema, activeSchema: 1, runtime: { node: identity.runtime.node, modules: identity.runtime.modules },
    ...(args[2] && { profile: args[2] }), inventorySha256: identity.inventorySha256, toolchainSha256: identity.toolchainSha256,
    materialSha256: identity.materialSha256, packageSha256: signed.packageSha256 };
  const policy = { keys: [{ id: 'fixture', publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }) as string }],
    executionReportSha256: evidence.report.sha256,
    requiredScenarios: evidence.logs.map(({ id, sha256 }) => ({ id, evidenceSha256: sha256 })) };
  return { path, port, expected, policy };
}
