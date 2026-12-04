/**
 * MCP HEADER VALUES TRAVEL IN THE ENVIRONMENT, NEVER IN ARGV (POD-7887).
 *
 * A mounted MCP server's headers carry secrets: the server-wide token, a session's tool token,
 * the superagent's thread token. A process's argv is readable by every user on the machine (the
 * process list); its environment only by its own user. So a harness that takes its MCP servers
 * on the command line gets each header value as an environment variable and names that variable
 * in its argv: Codex with `env_http_headers` (and `bearer_token_env_var` for the bearer), Claude
 * with a `${VAR}` placeholder it expands when it reads `--mcp-config`.
 */

/** The prefix of every variable a header value rides in, so the names say what they hold, and
 *  so a harness that can keep variables out of the commands the agent runs can name them all
 *  with one pattern (POD-7893). */
export const MCP_HEADER_ENV_PREFIX = 'PODIUM_MCP_HEADER_'

function envSegment(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, '_')
}

/**
 * The variable one header of one server rides in, unique within `env`: two names that differ
 * only in characters the variable cannot hold get distinct variables.
 */
export function mcpHeaderEnvVariable(
  env: Readonly<Record<string, string>>,
  server: string,
  header: string,
): string {
  const base = `${MCP_HEADER_ENV_PREFIX}${envSegment(server)}__${envSegment(header)}`
  let name = base
  for (let n = 2; name in env; n++) name = `${base}_${n}`
  return name
}

/** One HTTP server of a Claude-shaped MCP configuration, as the harnesses read it. */
export interface McpHttpServer {
  type: string
  url: string
  headers?: Record<string, string>
}

/**
 * A Claude-shaped MCP configuration whose header values are `${VAR}` placeholders, and the
 * environment that fills them. Claude expands environment variables in every `--mcp-config` it
 * reads, inline JSON included (verified on Claude Code 2.1.336: the server received the value,
 * the argv held only the placeholder). Servers without a `url` are dropped.
 */
export function claudeMcpConfigWithEnvHeaders(
  servers: Readonly<
    Record<string, { type?: string; url?: string; headers?: Record<string, string> }>
  >,
): { config: string; env: Record<string, string> } {
  const env: Record<string, string> = {}
  const out: Record<string, McpHttpServer> = {}
  for (const [name, srv] of Object.entries(servers)) {
    if (!srv.url) continue
    const headers = Object.entries(srv.headers ?? {})
    const placeholders: Record<string, string> = {}
    for (const [header, value] of headers) {
      const variable = mcpHeaderEnvVariable(env, name, header)
      env[variable] = value
      placeholders[header] = `\${${variable}}`
    }
    out[name] = {
      type: 'http',
      url: srv.url,
      ...(headers.length > 0 ? { headers: placeholders } : {}),
    }
  }
  return { config: JSON.stringify({ mcpServers: out }), env }
}
