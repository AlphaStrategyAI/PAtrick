import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

declare const PATRICK_BUNDLED_VAULT_KIT: boolean;

export function resolveVaultKit(callerUrl: string, sourceRelativePath: string) {
  const standaloneDir = fileURLToPath(new URL('./assets/vault-kit/', callerUrl));
  if (statSync(standaloneDir, { throwIfNoEntry: false })?.isDirectory()) return standaloneDir;
  const bundled = typeof PATRICK_BUNDLED_VAULT_KIT !== 'undefined' && PATRICK_BUNDLED_VAULT_KIT;
  return fileURLToPath(new URL(bundled ? '../assets/vault-kit/' : sourceRelativePath, callerUrl));
}
