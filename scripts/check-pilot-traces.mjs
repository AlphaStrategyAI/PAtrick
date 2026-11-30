import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admitReadRoot, readRegularFile, sha256 } from '../deploy/lib/release.mjs';
import { assertPilotTraceConsistency } from '../tests/support/pilot-trace.ts';

/** Reads and validates one reviewed pilot trace file.
 * The trace directory is the trusted unit. Its ancestors are shared system
 * directories, so only a substituted ancestor refuses the read.
 */
export async function checkPilotTraces(path) {
  const absolute = resolve(path);
  const root = dirname(absolute);
  const bytes = await readRegularFile(absolute, 1024 * 1024, admitReadRoot(root, { allowAncestorEntriesChange: true }));
  const traces = JSON.parse(bytes.toString('utf8'));
  const checked = assertPilotTraceConsistency(traces, root);
  const routes = traces.map(({ route, evidenceRefs }) => ({ route, evidenceRefs }));
  return { ...checked, traceSha256: sha256(bytes), routes };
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
