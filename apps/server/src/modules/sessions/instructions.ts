import type { AgentKind, IssueId, SessionId, UserId } from '@podium/model'
import type { AgentInstruction, ToolMount } from '@podium/protocol'

export interface SessionInstructionContext {
  sessionId: SessionId
  cwd: string
  agentKind: AgentKind
  issueId?: IssueId
  workflowRevisionId?: string
  /** The agent profile the session starts from (POD-6107); its instructions are
   *  the `podium:profile` source. */
  agentProfileId?: string
  /** Resurrection only rehydrates instructions already attached to the session;
   * it must not adopt a default that appeared after the conversation began. */
  existingOnly?: boolean
  /** The session's owner. Tool mount providers get it (POD-7776); every start names it. */
  ownerUserId?: UserId
}

export interface SessionInstructionContribution {
  content: string
  /** Runs only after the session row and spawn command exist. Providers use this
   * for side effects that must not survive a failed spawn preparation. */
  afterSpawn?(): Promise<void>
}

export interface SessionInstructionProvider {
  /** Stable attribution and de-duplication key carried to the daemon. */
  source: string
  prepare(context: SessionInstructionContext): Promise<SessionInstructionContribution | null>
}

export interface PreparedSessionInstructions {
  instructions: AgentInstruction[]
  /** The session's tool mounts for this process start (POD-7776), resolved beside the
   *  instructions; absent or empty when no provider mounts anything for it. */
  toolMounts?: ToolMount[]
  commit(): Promise<void>
}

/** Composable preparation seam for non-user agent instructions. Features
 * register providers; session creation resolves them once, sends the attributed
 * fragments through the hidden harness channel, then commits provider side
 * effects after the spawn exists. */
export class SessionInstructionRegistry {
  private readonly providers = new Map<string, SessionInstructionProvider>()

  register(provider: SessionInstructionProvider): void {
    const source = provider.source.trim()
    if (!source) throw new Error('session instruction provider needs a source')
    if (this.providers.has(source))
      throw new Error(`duplicate session instruction provider: ${source}`)
    this.providers.set(source, { ...provider, source })
  }

  async prepare(context: SessionInstructionContext): Promise<PreparedSessionInstructions> {
    const contributions: Array<{
      provider: SessionInstructionProvider
      prepared: SessionInstructionContribution
      content: string
    }> = []
    for (const provider of this.providers.values()) {
      const prepared = await provider.prepare(context)
      const content = prepared?.content.trim()
      if (prepared && content) contributions.push({ provider, prepared, content })
    }
    let committed = false
    return {
      instructions: contributions.map(({ provider, content }) => ({
        source: provider.source,
        content,
      })),
      async commit() {
        if (committed) return
        committed = true
        for (const { prepared } of contributions) await prepared.afterSpawn?.()
      },
    }
  }
}
