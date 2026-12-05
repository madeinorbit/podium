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
