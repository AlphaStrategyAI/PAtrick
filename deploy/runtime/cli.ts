import { createPatrickCli } from '../cli/patrick.mjs';
import {
  createRuntimeCli,
  isRuntimeMain,
  unavailableRuntimeDiagnostic,
  type RuntimeProvisioning,
} from './composition.js';

export { applyHostRegistry, createFirstInstallCli, hostRegistryRoot, planHostRegistry, readHostRegistry, runInstalledRecovery,
  type InstalledRecoveryEnrollment } from './composition.js';
export { firstInstallRoleApproval, prepareFirstInstallGeneration, registerFirstInstallRoleJobs,
  type FirstInstallRoleRegistration } from './install-preview.js';
export { firstInstallSelectionOrder } from './lifecycle-generation.js';
export { activateDarwinFirstInstall, type FirstInstallActivationRegistration } from '../host/first-install-activation.js';
export { createDarwinUninstallEnrollment, uninstallPlanSha256, type UninstallEnrollment } from '../host/uninstall.js';
export { createDarwinRoleLifecycleEnrollment, roleLifecyclePlanSha256, type RoleLifecycleEnrollment } from '../host/role-lifecycle.js';

export function createInstalledCli(provisioning: RuntimeProvisioning) {
  return createRuntimeCli(provisioning);
}

async function main(): Promise<void> {
  const result = await createPatrickCli().run(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.exitCode;
}

if (isRuntimeMain(import.meta.url)) {
  void main().catch(() => {
    const result = unavailableRuntimeDiagnostic();
    process.stderr.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.exitCode;
  });
}
