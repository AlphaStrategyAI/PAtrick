import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { admitReadRoot, readRegularFile, RELEASE_LIMITS, sha256, validatePaths } from '../deploy/lib/release.mjs';
import { providerPilotEvidenceFile, verifyReviewedPilotTraces } from './check-pilot-traces.mjs';
import { releaseEvidencePlan } from './release-evidence-plan.mjs';
import { installedHostEvidenceFile, verifyInstalledHostEvidence } from './verify-installed-host-evidence.mjs';
import { nativeExecutorEvidenceFile, requireSameAcceptanceHost, verifyNativeExecutorEvidence } from './verify-native-executor-evidence.mjs';
import { readDarwinAcceptancePins } from './verify-signed-darwin-assets.mjs';

const commitPattern = /^[0-9a-f]{40}$/;
const usage = 'usage: node scripts/check-release-evidence.mjs [--require-complete <candidate-commit>] <release-evidence-dir> [--darwin-pins <file>]';

function fail(message) {
  throw new Error(message);
}

export async function checkReleaseEvidence(root, { commit, hostAcceptance, providerPilotAcceptance, nativeExecutorAcceptance } = {}) {
  const strict = commit !== undefined;
  let admission;
  if (strict) {
    try {
      admission = admitReadRoot(resolve(root), { allowAncestorEntriesChange: true });
    } catch (error) {
      fail(`invalid release evidence root: ${error.message}`);
    }
  }

  async function readEvidence(relativePath, label) {
    if (strict) {
      try {
        validatePaths([relativePath]);
        return await readRegularFile(join(root, relativePath), RELEASE_LIMITS.artifactBytes, admission);
      } catch (error) {
        fail(`${label}: ${error.message}`);
      }
    }
    const path = join(root, relativePath);
    if (!existsSync(path)) fail(`missing ${label}: ${path}`);
    return readFileSync(path);
  }

  async function readJson(path, label) {
    const bytes = await readEvidence(path, label);
    try {
      return JSON.parse(bytes);
    } catch (error) {
      fail(`invalid JSON for ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const manifest = await readJson('manifest.json', 'manifest');
  if (!manifest || typeof manifest !== 'object') fail('manifest must be an object');
  if (!manifest.versions || typeof manifest.versions !== 'object') fail('manifest.versions is required');
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) fail('manifest.tasks is required');

  const incomplete = [];
  const tasks = new Set();
  let verifiedHost;
  let installedHost;
  let nativeExecutor;
  if (strict && manifest.versions.code !== commit) incomplete.push('manifest: candidate commit mismatch');
  let checked = 0;
  for (const taskId of manifest.tasks) {
    if (typeof taskId !== 'string' || !/^T\d{2}$/.test(taskId)) fail(`invalid task id: ${taskId}`);
    if (strict && tasks.has(taskId)) fail(`duplicate release task ${taskId}`);
    tasks.add(taskId);
    const seen = new Set();
    const report = await readJson(`tasks/${taskId}.json`, `task ${taskId}`);
    if (report.task !== taskId) fail(`task file ${taskId} has task=${report.task}`);
    if (!Array.isArray(report.scenarios)) fail(`task ${taskId} is missing scenarios`);
    const planned = releaseEvidencePlan[taskId]?.scenarios ?? [];
    for (const scenario of report.scenarios) {
      const label = `${taskId}/${scenario?.id ?? '<missing-id>'}`;
      if (!scenario || typeof scenario !== 'object') fail(`invalid scenario in ${taskId}`);
      if (typeof scenario.id !== 'string' || scenario.id.length === 0) fail(`scenario id missing in ${taskId}`);
      if (typeof scenario.command !== 'string' || scenario.command.length === 0) fail(`${label} is missing command`);
      if (typeof scenario.exitCode !== 'number' || !Number.isInteger(scenario.exitCode)) {
        fail(`${label} is missing integer exitCode`);
      }
      if (!scenario.versions || typeof scenario.versions !== 'object' || Object.keys(scenario.versions).length === 0) {
        fail(`${label} is missing versions`);
      }
      if (!['passed', 'failed', 'blocked', 'pending'].includes(scenario.status)) {
        fail(`${label} has invalid status ${scenario.status}`);
      }
      if (strict) {
        if (seen.has(scenario.id)) fail(`duplicate scenario ${label}`);
        seen.add(scenario.id);
        if (scenario.versions.code !== commit) incomplete.push(`${label}: candidate commit mismatch`);
        if (scenario.status !== 'passed') incomplete.push(`${label}: ${scenario.status}`);
      }
      if (scenario.status === 'passed') {
        if (scenario.exitCode !== 0) fail(`${label} passed with non-zero exitCode`);
        if (!scenario.evidenceFile || !scenario.evidenceSha256) {
          fail(`cannot mark scenario ${scenario.id} as passed without evidence`);
        }
        if (!/^[a-f0-9]{64}$/.test(scenario.evidenceSha256)) fail(`${label} evidenceSha256 is not sha256 hex`);
        if (typeof scenario.evidenceFile !== 'string') fail(`${label} invalid evidence file`);
        const actual = sha256(await readEvidence(scenario.evidenceFile, `${label} evidence file`));
        if (actual !== scenario.evidenceSha256) fail(`${label} evidence hash mismatch`);

        const entry = strict && planned.find(item => item.id === scenario.id);
        if (entry?.installedHostAcceptance) {
          if (!hostAcceptance) incomplete.push(`${label}: installed-host receipt pin missing`);
          else if (scenario.evidenceFile !== installedHostEvidenceFile) {
            incomplete.push(`${label}: evidence file is not the reviewed installed-host receipt`);
          } else if (scenario.evidenceSha256 !== hostAcceptance.receiptSha256) {
            incomplete.push(`${label}: installed-host receipt differs from reviewed digest`);
          } else {
            try {
              verifiedHost ??= verifyInstalledHostEvidence(path => readEvidence(path, 'installed-host evidence'),
                { ...hostAcceptance, commit });
              installedHost = await verifiedHost;
            } catch (error) {
              incomplete.push(`${label}: ${error.message}`);
            }
          }
        } else if (entry?.nativeExecutorAcceptance) {
          if (!nativeExecutorAcceptance) incomplete.push(`${label}: native executor receipt pin missing`);
          else if (scenario.evidenceFile !== nativeExecutorEvidenceFile) {
            incomplete.push(`${label}: evidence file is not the reviewed native executor receipt`);
          } else {
            try {
              nativeExecutor = await verifyNativeExecutorEvidence(path => readEvidence(path, 'native executor evidence'),
                { ...nativeExecutorAcceptance, commit });
            } catch (error) {
              incomplete.push(`${label}: ${error.message}`);
            }
          }
        } else if (entry?.providerPilotAcceptance) {
          if (!providerPilotAcceptance) incomplete.push(`${label}: provider-pilot receipt pin missing`);
          else if (scenario.evidenceFile !== providerPilotEvidenceFile) {
            incomplete.push(`${label}: evidence file is not the reviewed provider-pilot receipt`);
          } else {
            try {
              await verifyReviewedPilotTraces(join(root, scenario.evidenceFile), { ...providerPilotAcceptance, commit });
            } catch (error) {
              incomplete.push(`${label}: ${error.message}`);
            }
          }
        } else if (entry && !entry.command) {
          incomplete.push(`${label}: target acceptance validator unavailable`);
        }
      }
      checked += 1;
    }
    if (strict) {
      for (const { id } of planned) {
        if (!seen.has(id)) incomplete.push(`missing release scenario ${taskId}/${id}`);
      }
    }
  }

  if (strict) {
    if (nativeExecutor && installedHost) {
      try {
        requireSameAcceptanceHost(nativeExecutor.host, installedHost.host);
      } catch (error) {
        incomplete.push(`T09/executor-production-admission: ${error.message}`);
      }
    }
    for (const id of Object.keys(releaseEvidencePlan)) {
      if (!tasks.has(id)) incomplete.push(`missing release task ${id}`);
    }
    if (incomplete.length) fail(incomplete.join('\n'));
  }
  return checked;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const strict = args[0] === '--require-complete';
    const commit = strict ? args[1] : undefined;
    const root = strict ? args[2] : args[0];
    const options = args.slice(strict ? 3 : 1);
    if (!root || root.startsWith('-') || (strict && !commitPattern.test(commit ?? '')) ||
      (options.length !== 0 && !(strict && options.length === 2 && options[0] === '--darwin-pins' &&
        options[1] && !options[1].startsWith('-')))) fail(usage);
    const approved = options.length ? await readDarwinAcceptancePins(options[1]) : undefined;
    if (approved && approved.source.commit !== commit) fail('Darwin pins candidate commit mismatch');
    const checked = await checkReleaseEvidence(root, { ...approved, commit });
    console.log(`checked ${checked} scenario(s)${strict ? ` for candidate commit ${commit}` : ''}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
