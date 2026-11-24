/** Person-facing install refusals. Adapter diagnostics never supply display text. */
import type { AgentInventory } from '@podium/model'
import { GENERATED_BUNDLED_DESCRIPTORS } from './adapters/bundled-descriptors.generated'
import { harnessVersionPolicyFor } from './version-policy'

export type HarnessInstallReasonCode =
  | 'managed-install-unsupported'
  | 'own-install-present'
  | 'own-install-unknown'

export interface HarnessInstallBlock {
  readonly reason: string
  readonly fix: string
}

interface InstallCopyContext {
  label: string
  minimum?: string
  manualInstall?: string
}

const INSTALL_COPY: Record<
  HarnessInstallReasonCode,
  (context: InstallCopyContext) => HarnessInstallBlock
> = {
  'managed-install-unsupported': ({ label, manualInstall }) => ({
    reason: `Podium can’t install ${label} for you yet.`,
    fix: manualInstall
      ? `Install it yourself: ${manualInstall}, then Check again.`
      : `Install ${label} yourself, then Check again.`,
  }),
  'own-install-present': ({ label, minimum }) => ({
    reason: `Podium can’t keep its own ${label} next to yours yet.`,
    fix: minimum
      ? `Update your own install to ${minimum} or newer, then Check again.`
      : `Update your own ${label} install, then Check again.`,
  }),
  'own-install-unknown': ({ label }) => ({
    reason: `Podium couldn’t check whether you have your own ${label} install.`,
    fix: 'Choose Check again before installing.',
  }),
}

/** Unknown codes and old daemons without a code get safe generic copy. Never read `reason`. */
export function harnessInstallBlock(
  kind: string,
  management: NonNullable<AgentInventory['management']> & { installable: false },
): HarnessInstallBlock
export function harnessInstallBlock(
  kind: string,
  management: AgentInventory['management'],
): HarnessInstallBlock | undefined
export function harnessInstallBlock(
  kind: string,
  management: AgentInventory['management'],
): HarnessInstallBlock | undefined {
  if (management?.installable !== false) return undefined
  const label = GENERATED_BUNDLED_DESCRIPTORS.find((row) => row.kind === kind)?.label ?? kind
  const floor = harnessVersionPolicyFor(kind)?.minimum
  const minimum = floor ? `${floor.major}.${floor.minor}.${floor.patch ?? 0}` : undefined
  const code = management.reasonCode
  const copy =
    code && Object.hasOwn(INSTALL_COPY, code)
      ? INSTALL_COPY[code as HarnessInstallReasonCode]
      : INSTALL_COPY['managed-install-unsupported']
  return copy({ label, minimum, manualInstall: management.manualInstall })
}
