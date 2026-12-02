/**
 * Memory persistence composition. No forwarding methods: consumers must name
 * whether they need summaries, stable identity, mirror cursors, or transcript FTS.
 */
import { ConversationIndexRepository } from './conversations/index'
import { TranscriptMirrorRepository } from './conversations/mirror'
import { ConversationRegistryRepository } from './conversations/registry'
import { TranscriptIndexRepository } from './conversations/transcript-index'
import type { WorkspaceQueries } from './executor/sync-drizzle'

export class ConversationsRepository {
  readonly index: ConversationIndexRepository
  readonly registry: ConversationRegistryRepository
  readonly mirror: TranscriptMirrorRepository
  readonly transcriptIndex: TranscriptIndexRepository

  constructor(queries: WorkspaceQueries) {
    // The sub-repositories of this aggregate are composed HERE and nowhere else,
    // so the one query capability this aggregate is handed is passed straight
    // down [POD-3254, spec rule 27b]. They take the same object for the same
    // reason: B1 fills it with the asynchronous pair and none of them changes.
    this.index = new ConversationIndexRepository(queries)
    this.registry = new ConversationRegistryRepository(queries)
    this.mirror = new TranscriptMirrorRepository(queries)
    this.transcriptIndex = new TranscriptIndexRepository(queries)
  }

  /**
   * A SECOND WRITER'S SEARCH (POD-7704): take the booting store's decision, build
   * nothing. Its {@link ensureFts} made the index and its feeding triggers, which are the
   * file's and so feed this connection's writes too; what this side needs is to know the
   * index is there, so its own search reads it and its transcript indexer writes to it.
   * `present` is what the file holds, read by the caller.
   */
  adoptFts(enabled: boolean, present: { conversations: boolean; transcripts: boolean }): void {
    this.index.adoptFts(enabled && present.conversations)
    this.transcriptIndex.adoptFts(enabled && present.transcripts)
  }

  /**
   * Per-boot full-text setup, gated by the `command-palette` flag (PDM-25).
   * Enabled: tables, triggers and a rebuild. Disabled: the conversations
   * triggers are dropped so writes stop paying for an index nobody reads, and
   * both repositories report unavailable, which turns search into its LIKE
   * fallback and the transcript indexer into a no-op.
   */
  async ensureFts(enabled: boolean): Promise<void> {
    if (enabled) {
      await this.index.enableFts()
      await this.transcriptIndex.enableFts()
      return
    }
    await this.index.disableFts()
    this.transcriptIndex.disableFts()
  }
}
