/**
 * WHERE THE ASSISTANT MCP LIVES, AND WHO SIGNS ITS TOKENS (POD-9276).
 *
 * Outside assistants (ChatGPT, Claude, Grok, any MCP client) connect to
 * `<API origin>/assistant/mcp`. That address is also the OAuth RESOURCE identifier (RFC 8707):
 * every access token carries it as `aud`. The internal `/mcp` (mcp-route.ts) is another route
 * with another credential and other tools; neither takes the other's.
 *
 * NOTHING HERE IS DERIVED FROM A REQUEST. The hosted edition's plugin names the address, the
 * issuer and its keys ({@link PluginAssistantEndpoint}); without it the endpoint is off, as on
 * every self-hosted server.
 */

import type { WorkspaceId } from '@podium/model'
import type { JSONWebKeySet } from 'jose'

/** The endpoint's path. Connected assistants keep this address: it never changes. */
export const ASSISTANT_MCP_PATH = '/assistant/mcp'

/** The well-known segment of protected-resource metadata (RFC 9728). */
export const PROTECTED_RESOURCE_METADATA_ROOT_PATH = '/.well-known/oauth-protected-resource'

/** RFC 9728 section 3.1: the well-known segment goes before the resource's path. */
export const PROTECTED_RESOURCE_METADATA_PATH = `${PROTECTED_RESOURCE_METADATA_ROOT_PATH}${ASSISTANT_MCP_PATH}`

/** The only scope the endpoint takes and advertises. */
export const ASSISTANT_SCOPE = 'podium.tasks'

/**
 * WHAT THE HOSTED EDITION GIVES THE ENDPOINT, `PodiumPlugin.assistantEndpoint`: the public
 * address and the sign-in server whose tokens it takes. Read at the start of a process with
 * the `api` role; a malformed one fails the start.
 */
export interface PluginAssistantEndpoint {
  /**
   * The public address, `<API origin>/assistant/mcp`: what people give their assistant, and
   * the exact `aud` of its tokens.
   */
  readonly resource: string
  /** The exact `iss` of its tokens, `<API origin>/platform/auth`. */
  readonly issuer: string
  /**
   * The issuer's published signing keys, read in this process and never over the network. The
   * endpoint keeps the answer for some minutes and asks again for a key it does not know. A
   * throw answers the assistant "try again", never "sign in again".
   */
  keys(): Promise<JSONWebKeySet>
  /**
   * Where the web app shows this workspace, for the links the tools answer with:
   * `<app origin>/w/<slug>`. Asked once per tool call.
   */
  workspaceAppUrl(workspaceId: WorkspaceId): Promise<string>
}

/** The endpoint's addresses, from a plugin's configuration. */
export interface AssistantEndpointAddress {
  readonly resource: string
  readonly origin: string
  readonly issuer: string
  /** The metadata address the 401 challenge points at. */
  readonly metadataUrl: string
}

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '127.0.0.1' || host === '[::1]'

/** The addresses of `config`, or a throw that names what is wrong with it. */
export function assistantEndpointAddress(
  config: Pick<PluginAssistantEndpoint, 'resource' | 'issuer'>,
): AssistantEndpointAddress {
  const wrong = (what: string): Error =>
    new Error(`assistant endpoint: ${what}; got ${JSON.stringify(config.resource)}`)
  if (!URL.canParse(config.resource)) throw wrong('the address is not a URL')
  const url = new URL(config.resource)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname)))
    throw wrong('the address must be https')
  // The exact string is the audience, so it has one spelling.
  if (config.resource !== `${url.origin}${ASSISTANT_MCP_PATH}`)
    throw wrong(`the address must be <API origin>${ASSISTANT_MCP_PATH}`)
  if (!URL.canParse(config.issuer))
    throw new Error(
      `assistant endpoint: the issuer is not a URL; got ${JSON.stringify(config.issuer)}`,
    )
  return {
    resource: config.resource,
    origin: url.origin,
    issuer: config.issuer,
    metadataUrl: `${url.origin}${PROTECTED_RESOURCE_METADATA_PATH}`,
  }
}

/** RFC 9728 section 2. A client takes the first authorization server; there is one. */
export const protectedResourceMetadata = (address: AssistantEndpointAddress) => ({
  resource: address.resource,
  authorization_servers: [address.issuer],
  scopes_supported: [ASSISTANT_SCOPE],
  bearer_methods_supported: ['header'],
  resource_name: 'Podium',
})
