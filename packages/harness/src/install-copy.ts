/** Person-facing install refusals. Adapter diagnostics never supply display text. */
import type { AgentInventory, Inventory } from '@podium/model'
import { GENERATED_BUNDLED_DESCRIPTORS } from './adapters/bundled-descriptors.generated'
import { harnessVersionPolicyFor } from './version-policy'

export type HarnessInstallReasonCode =
  | 'managed-install-unsupported'
  | 'platform-unsupported'
  | 'install-unavailable'
  | 'own-install-present'
  | 'own-install-unknown'

export interface HarnessInstallBlock {
  readonly reason: string
  readonly fix: string
  readonly install?: { readonly kind: 'command' | 'url'; readonly value: string }
}

interface InstallCopyContext {
  label: string
  minimum?: string
  platform: string
}

const INSTALL_COPY: Record<
  HarnessInstallReasonCode,
  (context: InstallCopyContext) => HarnessInstallBlock
> = {
  'managed-install-unsupported': ({ label }) => ({
    reason: `Podium can’t install ${label} for you yet.`,
    fix: 'Install it yourself. Podium notices it within a minute.',
  }),
  'platform-unsupported': ({ label, platform }) => ({
    reason: `Podium can’t install ${label} on ${platform} yet.`,
    fix: 'Install it yourself. Podium notices it within a minute.',
  }),
  'install-unavailable': ({ label }) => ({
    reason: `Podium can’t install ${label} on this machine.`,
    fix: 'Install it yourself. Podium notices it within a minute.',
  }),
  'own-install-present': ({ label, minimum }) => ({
    reason: `Podium can’t keep its own ${label} next to yours yet.`,
    fix: minimum
      ? `Update your own install to ${minimum} or newer.`
      : `Update your own ${label} install.`,
  }),
  'own-install-unknown': ({ label }) => ({
    reason: `Podium couldn’t check whether you have your own ${label} install.`,
    fix: 'Podium checks again within a minute.',
  }),
}

/** Unknown codes and old daemons without a code get safe generic copy. Never read `reason`. */
export function harnessInstallBlock(
  kind: string,
  management: NonNullable<AgentInventory['management']> & { installable: false },
  platform?: Pick<Inventory, 'os' | 'arch'>,
): HarnessInstallBlock
export function harnessInstallBlock(
  kind: string,
  management: AgentInventory['management'],
  platform?: Pick<Inventory, 'os' | 'arch'>,
): HarnessInstallBlock | undefined
export function harnessInstallBlock(
  kind: string,
  management: AgentInventory['management'],
  platform?: Pick<Inventory, 'os' | 'arch'>,
): HarnessInstallBlock | undefined {
  if (management?.installable !== false) return undefined
  const label = GENERATED_BUNDLED_DESCRIPTORS.find((row) => row.kind === kind)?.label ?? kind
  const floor = harnessVersionPolicyFor(kind)?.minimum
  const minimum = floor ? `${floor.major}.${floor.minor}.${floor.patch ?? 0}` : undefined
  const code = management.reasonCode
  const copy =
    code && Object.hasOwn(INSTALL_COPY, code)
      ? INSTALL_COPY[code as HarnessInstallReasonCode]
      : INSTALL_COPY['install-unavailable']
  const os = platform?.os === 'darwin' ? 'macOS' : platform?.os === 'win32' ? 'Windows' : 'Linux'
  const block = copy({
    label,
    minimum,
    platform: platform ? `${os} ${platform.arch}` : 'this platform',
  })
  const value = management.manualInstall
  const install: HarnessInstallBlock['install'] =
    value && code !== 'own-install-present' && code !== 'own-install-unknown'
      ? {
          kind: management.manualInstallKind ?? (value.startsWith('https://') ? 'url' : 'command'),
          value,
        }
      : undefined
  return install ? { ...block, install } : block
}
