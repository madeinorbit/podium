import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * The environment a test starts Playwright's Chromium with (POD-9259).
 *
 * The agents VMs have no root access, so Chromium's system libraries are unpacked in a user
 * cache there. Only the browser gets them: a daemon or a systemd the test starts must not.
 * A lane toolchain's own library directory (a libasound built for a newer glibc) is dropped,
 * because Chromium exits at once with it.
 */
export function chromiumLibraryEnv(
  source: NodeJS.ProcessEnv = process.env,
  cache: string = join(homedir(), '.cache/podium-chromium-deps/root/usr/lib/x86_64-linux-gnu'),
): Record<string, string> {
  const { LD_LIBRARY_PATH: inherited, ...rest } = source
  const libraries = (inherited ?? '')
    .split(':')
    .filter((dir) => dir && dir !== cache && !dir.includes('podium-lanes-toolchain'))
  if (existsSync(cache)) libraries.unshift(cache)
  return Object.fromEntries(
    Object.entries({
      ...rest,
      ...(libraries.length > 0 ? { LD_LIBRARY_PATH: libraries.join(':') } : {}),
    }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
}
