import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admitReadRoot, readRegularFile, sha256, validatePaths } from '../deploy/lib/release.mjs';
import { assertPilotTraceConsistency, readPilotTraceRecords } from '../tests/support/pilot-trace.ts';

const providerPilotDirectory = 'evidence/provider-pilot/';
export const providerPilotEvidenceFile = providerPilotDirectory + 'receipt.json';
const maxReceiptBytes = 1024 * 1024;

/** Reads and validates one reviewed pilot trace file.
 * The trace directory is the trusted unit. Its ancestors are shared system
 * directories, so only a substituted ancestor refuses the read.
 */
export async function checkPilotTraces(path) {
  const absolute = resolve(path);
  const root = dirname(absolute);
  const bytes = await readRegularFile(absolute, maxReceiptBytes, admitReadRoot(root, { allowAncestorEntriesChange: true }));
  const traces = JSON.parse(bytes.toString('utf8'));
  const checked = assertPilotTraceConsistency(traces, root);
  const routes = traces.map(({ route, evidenceRefs }) => ({ route, evidenceRefs }));
  return { ...checked, traceSha256: sha256(bytes), routes };
}

export async function verifyReviewedPilotTraces(path, { receiptSha256, commit, assets }) {
  const absolute = resolve(path);
  const root = dirname(absolute);
  const admission = admitReadRoot(root, { allowAncestorEntriesChange: true });
  const bytes = await readRegularFile(absolute, maxReceiptBytes, admission);
  if (sha256(bytes) !== receiptSha256) throw new Error('provider-pilot receipt differs from reviewed digest');
  const receipt = JSON.parse(bytes);
  if (receipt?.format !== 'patrick-provider-pilot-acceptance-v1') throw new Error('invalid provider-pilot receipt');
  const { candidate, traces } = receipt;
  const { packages } = candidate ?? {};
  if (candidate?.sourceCommit !== commit || !packages || Object.keys(packages).length !== 2 ||
    !['arm64', 'x64'].every(arch => typeof packages[arch] === 'string' && packages[arch] === assets[arch]?.packageSha256)) {
    throw new Error('provider-pilot candidate mismatch');
  }
  const records = readPilotTraceRecords(traces, root);
  admission.validate();
  const files = new Map([[providerPilotEvidenceFile, bytes]]);
  for (const [relativePath, record] of records) {
    const output = providerPilotDirectory + relativePath;
    if (files.has(output)) throw new Error('invalid provider-pilot readback path');
    files.set(output, record);
  }
  validatePaths([...files.keys()].sort());
  return files;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !args[0] || args[0].startsWith('-')) throw new Error('PILOT_TRACE_ARGUMENT_INVALID');
  console.log(JSON.stringify(await checkPilotTraces(args[0]), null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const codes = ['PILOT_TRACE_ARGUMENT_INVALID', 'PILOT_TRACE_INVALID', 'PILOT_EVIDENCE_INVALID'];
    console.error(codes.includes(error?.message) ? error.message : 'PILOT_TRACE_INPUT_UNAVAILABLE');
    process.exitCode = 1;
  });
}
