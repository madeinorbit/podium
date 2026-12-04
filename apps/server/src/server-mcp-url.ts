/**
 * WHERE AN AGENT REACHES THIS DEPLOYMENT'S OWN `/mcp` ROUTE (POD-7901).
 *
 * A tool mount provider that mounts the server's own `/mcp` route needs its URL. The route is
 * served by a process with the `api` role, but a start is resolved by whichever process holds the
 * daemon's link, which in a split deployment may not serve the API. So every process resolves
 * the same answer, in this order:
 *
 * 1. `PODIUM_MCP_URL`, the deployment's own answer. A split deployment sets it on every process.
 * 2. A process that serves the API itself: its own listener on loopback, as the self-hosted
 *    server has always mounted it (the agent runs on the server's host).
 * 3. The public URL (`PODIUM_PUBLIC_URL` / `publicUrl`) with the path `/mcp`.
 * 4. None: a provider that mounts `/mcp` contributes nothing, and the boot says so once.
 *
 * In hosted mode the caller adds the workspace to the answer (`selfCallUrl`), per workspace.
 */

/** The environment variable a split deployment names its `/mcp` URL with. */
export const MCP_URL_ENV = 'PODIUM_MCP_URL'

/**
 * The `/mcp` URL the environment names, or undefined when it names none. A value that is not an
 * absolute http(s) URL fails the boot, as other malformed deployment settings do.
 */
export function configuredMcpUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[MCP_URL_ENV]?.trim()
  if (!raw) return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${MCP_URL_ENV}: not a valid URL: ${JSON.stringify(raw)}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${MCP_URL_ENV}: must start with https:// or http:// (got ${raw})`)
  }
  if (url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new Error(`${MCP_URL_ENV}: must carry no fragment and no credentials (got ${raw})`)
  }
  return url.href
}

/** The `/mcp` URL of this process, by the order above; undefined when it knows none. */
export function serverMcpUrl(input: {
  /** `configuredMcpUrl()`. */
  configured: string | undefined
  /** This process's listening port when it serves the API, else undefined. */
  apiPort: number | undefined
  /** The deployment's public URL, a bare origin. */
  publicUrl: string | undefined
}): string | undefined {
  if (input.configured) return input.configured
  if (input.apiPort) return `http://127.0.0.1:${input.apiPort}/mcp`
  if (input.publicUrl) return new URL('/mcp', input.publicUrl).href
  return undefined
}
