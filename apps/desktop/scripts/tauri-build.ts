/**
 * `tauri build` with the arguments given, on Linux with a newer Tauri CLI than elsewhere.
 *
 * The AppImage is built on Ubuntu 24.04 so that it starts there. The older CLI packs that
 * system's libwayland-client.so.0 into it, and on a newer system (Ubuntu 26.04) the system's own
 * graphics libraries cannot work with that copy: the window stays blank with
 * `EGL_BAD_PARAMETER` (POD-9561). From 2.12.1 on the CLI leaves the library out. macOS and Windows
 * keep the CLI their signed builds are proven with; once those move on, this script can go.
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const name = process.platform === 'linux' ? '@tauri-apps/cli-linux-build' : '@tauri-apps/cli'
const cli = join(
  dirname(createRequire(import.meta.url).resolve(`${name}/package.json`)),
  'tauri.js',
)
const { status } = spawnSync('node', [cli, 'build', ...process.argv.slice(2)], { stdio: 'inherit' })
process.exit(status ?? 1)
