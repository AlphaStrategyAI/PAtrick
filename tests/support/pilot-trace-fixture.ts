import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PilotEvidence, PilotTrace } from './pilot-trace.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function pilotTraceFixture(root: string) {
  const traces: PilotTrace[] = (['direct-pr', 'answered-pr', 'stale-blocked'] as const).map((route, index) => ({
    route, workId: `work-${index}`, generation: 1, sourceRevision: `source-${index}`,
    standardRevision: 'standard-4', evidenceEpoch: 3, caseId: index < 2 ? `case-${index}` : null,
    grantId: `grant-${index}`, answerReceiptId: index === 1 ? 'answer-1' : null,
    pr: index < 2 ? { effectId: `effect-${index}`, headSha: 'a'.repeat(40), treeSha: 'b'.repeat(40) } : null,
    observedWorkIds: [`work-${index}`], verifiedPrCount: index < 2 ? 1 : 0, unauthorizedEffects: 0,
    evidenceRefs: [],
  }));
  const records: PilotEvidence[][] = [];
  for (const [index, trace] of traces.entries()) {
    const subject = { workId: trace.workId, generation: trace.generation, sourceRevision: trace.sourceRevision,
      standardRevision: trace.standardRevision, evidenceEpoch: trace.evidenceEpoch };
    const files: PilotEvidence[] = [
      { version: '1.0', kind: 'source', subject, value: { sourceRevision: trace.sourceRevision } },
      { version: '1.0', kind: 'standard', subject, value: { standardRevision: trace.standardRevision, evidenceEpoch: trace.evidenceEpoch } },
      { version: '1.0', kind: 'audit', subject, value: { observedWorkIds: trace.observedWorkIds,
        verifiedPrCount: trace.verifiedPrCount, unauthorizedEffects: trace.unauthorizedEffects } },
    ];
    if (trace.grantId) files.push({ version: '1.0', kind: 'grant', subject, value: { grantId: trace.grantId } });
    if (trace.answerReceiptId) files.push({ version: '1.0', kind: 'answer', subject,
      value: { answerReceiptId: trace.answerReceiptId, validity: 'verified' } });
    if (trace.pr) files.push({ version: '1.0', kind: 'pr', subject, value: { ...trace.pr, status: 'verified' } });
    if (trace.caseId) files.push({ version: '1.0', kind: 'case', subject, value: { caseId: trace.caseId } });
    if (trace.route === 'stale-blocked') files.push({ version: '1.0', kind: 'blocker', subject,
      value: { effectId: 'intent-2', grantId: trace.grantId, status: 'conflict', reason: 'fixed_branch_conflict' } });
    mkdirSync(join(root, `route-${index}`), { recursive: true });
    records.push(files);
    for (const record of files) write(index, record);
  }
  function write(index: number, record: PilotEvidence) {
    const path = `route-${index}/${record.kind}.json`;
    const text = JSON.stringify(record);
    writeFileSync(join(root, path), text);
    const ref = `${path}#sha256=${hash(text)}`;
    const trace = traces[index];
    trace.evidenceRefs = [...trace.evidenceRefs.filter(value => !value.startsWith(path + '#')), ref];
  }
  return { root, traces, records, write };
}

export function providerPilotEvidenceFixture(root: string, candidate: { sourceCommit: string; packages: Record<'arm64' | 'x64', string> }) {
  const evidenceFile = 'evidence/provider-pilot/receipt.json';
  const directory = join(root, dirname(evidenceFile));
  const { traces } = pilotTraceFixture(directory);
  const receipt = { format: 'patrick-provider-pilot-acceptance-v1', candidate, traces };
  function save() {
    const text = JSON.stringify(receipt);
    writeFileSync(join(root, evidenceFile), text);
    return { evidenceFile, evidenceSha256: hash(text) };
  }
  return { evidenceFile, directory, receipt, save };
}
