import { parseHarnessVersion } from '../../version-policy.js'

/** The managed release is a bare triple. External 2.x prints "opencode v2.6.7". */
export function opencodeV2(version: string | undefined): boolean {
  return parseHarnessVersion(version ?? '')?.major === 2
}
