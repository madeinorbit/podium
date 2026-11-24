import type { BuiltinHarnessKind } from '@podium/model'
import { type HarnessInstallReasonCode, harnessInstallBlock } from '../install-copy.js'
import { declaredValue } from '../manifest.js'
import { AGENT_MANIFESTS, harnessHasPodiumHome } from '../registry.js'
import { type InstallReleaseOptions, installRelease } from './managed-install.js'

/**
 * Section 4.7, shared by the install action and machine setup for every
 * adapter: a harness with a Podium home may be installed beside the person's
 * own copy; one without may be installed only where the person has none.
 */
export function managedInstallRefusal(
  kind: BuiltinHarnessKind,
  externalInstalled: boolean | null,
): HarnessInstallReasonCode | undefined {
  if (harnessHasPodiumHome(kind)) return undefined
  if (externalInstalled === null) return 'own-install-unknown'
  if (externalInstalled) return 'own-install-present'
  return undefined
}

/** Only a person's install action or the explicit machine-setup --agents request calls this. */
export async function requestManagedInstall(
  kind: BuiltinHarnessKind,
  externalInstalled: boolean | null,
  options: InstallReleaseOptions,
) {
  const refusal = managedInstallRefusal(kind, externalInstalled)
  const manifest = AGENT_MANIFESTS[kind]
  const reasonCode = !manifest.managedInstall.supported ? 'managed-install-unsupported' : refusal
  if (reasonCode) {
    const block = harnessInstallBlock(kind, {
      installable: false,
      reasonCode,
      manualInstall: manifest.descriptor.manualInstall ?? declaredValue(manifest.install)?.url({}),
    })
    throw new Error(`${block.reason} ${block.fix}`)
  }
  return await installRelease(kind, options)
}
