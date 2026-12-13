import { fileURLToPath } from 'node:url'

/**
 * Where a built website lives: the packaged headless bundle's env var, else the
 * source checkout's dist.
 *
 * ONE SPELLING PER WEBSITE. Both dirs are now read by more than the route that
 * serves them — `/version` reports the phone dist's identity and the update
 * context reports the desktop's — and "where is the phone website" answered in
 * three places is two answers waiting to disagree with the one that serves it.
 *
 * In a `bun build --compile` binary `import.meta.url` is not a file:// URL, so
 * the source default is guarded: an unresolvable dir means "API only" for that
 * SPA, never a crash.
 */
function distDir(declared: string | undefined, sourceRelative: string): string {
  if (declared) return declared
  try {
    return fileURLToPath(new URL(sourceRelative, import.meta.url))
  } catch {
    return ''
  }
}

/** The desktop shell (`vite build`), served at `/`. */
export function desktopWebDir(env: NodeJS.ProcessEnv = process.env): string {
  return distDir(env.PODIUM_WEB_DIR, '../../web/dist')
}

/** The phone shell (`expo export -p web`), served at `/mobile`. */
export function phoneWebDir(env: NodeJS.ProcessEnv = process.env): string {
  return distDir(env.PODIUM_MOBILE_WEB_DIR, '../../mobile/dist')
}
