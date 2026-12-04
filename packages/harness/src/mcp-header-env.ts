/**
 * MCP HEADER VALUES TRAVEL IN THE ENVIRONMENT, NEVER IN ARGV (POD-7887).
 *
 * A mounted MCP server's headers carry secrets: the server-wide token, a session's tool token,
 * the superagent's thread token. A process's argv is readable by every user on the machine (the
 * process list); its environment only by its own user. So a harness that takes its MCP servers
 * on the command line gets each header value as an environment variable and names that variable
 * in its argv: Codex with `env_http_headers` (and `bearer_token_env_var` for the bearer), and
 * keeps those variables out of the commands the agent runs (POD-7893).
 *
 * Claude has no switch that keeps a named variable out of its Bash tool's commands, so Claude
 * takes none of these: its servers ride an owner-only file (`claude-mcp-config.ts`, POD-7896).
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
