/**
 * TOOL MOUNTS FOR EVERY SESSION (POD-7776, part 1 of POD-7770's cut).
 *
 * A tool mount is one MCP server a session's agent is started with: a name, a URL and headers.
 * Server modules contribute them through providers, the way they contribute agent instructions
 * (`./instructions.ts`); the registry is resolved beside the instructions at every start AND
 * every resume, so a mount is built again for each process start and never stored on the
 * daemon or replayed from an older start. A harness whose manifest says `mcp: 'none'` gets no
 * mount: the registry skips every provider for it, which is not an error.
 *
 * The mounts travel with the instructions (the start material answer, or the `spawn` frame of a
 * first start), both frame types that are never logged: a mount's headers can hold the session
 * tool token, a secret.
 */
import type { AgentKind, UserId } from '@podium/model'
import { ToolMount } from '@podium/protocol'
import { harnessSupportsMcp } from '../../harness-manifest'
import type { SessionInstructionContext } from './instructions'

/** What a tool mount provider is told about the start: an instruction provider's context, the
 *  session's owner, and the session tool token, made on first use. */
export interface SessionToolMountContext extends SessionInstructionContext {
  ownerUserId: UserId
  /** The session's tool token in clear text (POD-7776 design 6): made and stored hashed the first
   *  time a provider asks for it, derived again for every later start. A provider that mounts
   *  the server's own `/mcp` route sends it so the route knows the calling session. */
  sessionToolToken(): Promise<string>
  /** Where the agent reaches this deployment's own `/mcp` route (POD-7901), the same in every
   *  server process, the ones that do not serve the API included. Undefined when the deployment
   *  names none: a provider that mounts the route then contributes nothing. */
  serverMcpUrl: string | undefined
}

/** What a provider contributes for one start: the mount's URL and headers. */
export interface SessionToolMountContribution {
  url: string
  headers?: Record<string, string>
}

export interface SessionToolMountProvider {
  /** Stable attribution key, unique among providers. */
  source: string
  /** The MCP server's name in the agent (lower-case letters, digits, dashes), unique among
   *  providers: two providers cannot mount one name. */
  mountName: string
  mount(context: SessionToolMountContext): Promise<SessionToolMountContribution | null>
}

/** The start's input, as the instruction port gets it, plus what only tool mounts need. */
export type SessionToolMountInput = SessionInstructionContext & {
  ownerUserId: UserId
}

/**
 * THE REGISTRY. Duplicates of a source or of a mount name fail at registration, which runs at
 * server start-up, like a duplicate instruction source.
 */
export class SessionToolMountRegistry {
  private readonly providers = new Map<string, SessionToolMountProvider>()
  private readonly names = new Set<string>()

  constructor(
    private readonly deps: {
      /** The session tool token's clear text, made on first use (`SessionToolTokens.tokenFor`). */
      sessionToolToken(input: SessionToolMountInput): Promise<string>
      /** Whether this harness takes MCP servers (the manifest's `mcp`); a test may replace it. */
      supportsMcp?(agentKind: AgentKind): boolean
      /** This deployment's own `/mcp` URL, asked once per start (`server-mcp-url.ts`). */
      serverMcpUrl?(): string | undefined
    },
  ) {}

  register(provider: SessionToolMountProvider): void {
    const source = provider.source.trim()
    if (!source) throw new Error('session tool mount provider needs a source')
    if (this.providers.has(source)) {
      throw new Error(`duplicate session tool mount provider: ${source}`)
    }
    const name = ToolMount.shape.name.safeParse(provider.mountName)
    if (!name.success) {
      throw new Error(
        `session tool mount provider ${source}: "${provider.mountName}" is not a mount name (lower-case letters, digits, dashes)`,
      )
    }
    if (this.names.has(name.data)) {
      throw new Error(`duplicate session tool mount name: ${name.data} (provider ${source})`)
    }
    this.providers.set(source, { ...provider, source, mountName: name.data })
    this.names.add(name.data)
  }

  /** How many providers are registered; nothing to resolve when none is. */
  get size(): number {
    return this.providers.size
  }

  /**
   * The mounts of one process start. Empty, without asking any provider, for a harness that
   * takes no MCP servers. A provider's contribution that does not parse as a mount is a fault of
   * that provider and fails the start, as a throwing instruction provider does.
   */
  async mountsFor(input: SessionToolMountInput): Promise<ToolMount[]> {
    if (this.providers.size === 0) return []
    const supportsMcp = this.deps.supportsMcp ?? harnessSupportsMcp
    if (!supportsMcp(input.agentKind)) return []
    let token: Promise<string> | undefined
    const context: SessionToolMountContext = {
      ...input,
      serverMcpUrl: this.deps.serverMcpUrl?.(),
      sessionToolToken: () => {
        token ??= this.deps.sessionToolToken(input)
        return token
      },
    }
    const mounts: ToolMount[] = []
    for (const provider of this.providers.values()) {
      const contribution = await provider.mount(context)
      if (!contribution) continue
      const parsed = ToolMount.safeParse({
        name: provider.mountName,
        url: contribution.url,
        headers: contribution.headers ?? {},
      })
      if (!parsed.success) {
        // The issue paths only: a header value is a secret and stays out of the message.
        const where = parsed.error.issues.map((issue) => issue.path.join('.') || '(mount)')
        throw new Error(
          `session tool mount provider ${provider.source} returned an invalid mount (${where.join(', ')})`,
        )
      }
      mounts.push(parsed.data)
    }
    return mounts
  }
}
