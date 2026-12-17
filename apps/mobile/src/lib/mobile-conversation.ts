import {
  buildTurnPreviewMembers,
  type ConversationOptions,
  ConversationService,
  type TurnPreviewMember,
} from '@podium/client-core/conversation'
import { lazy } from '@podium/mobx-helpers'
import { compareShallow } from 'mobx'
import { MobileConversationPresentation } from './conversation-presentation'
import { shapeMobileChatRow } from './transcript-feed'

/** The preview row kinds the phone draws (POD-9050). A kind the wire gains
 *  later is not drawn until the phone learns it. */
const DRAWN_PREVIEW_KINDS: ReadonlySet<string> = new Set(['text', 'running', 'thinking'])

/** The conversation owns phone row membership in the same source action. */
export class MobileConversation extends ConversationService {
  private readonly readers: Set<() => boolean>
  readonly presentation: MobileConversationPresentation

  constructor(
    options: ConversationOptions,
    presentationOptions: {
      collapseContext?: boolean
      hidePendingQuestion?: boolean
    } = {},
  ) {
    const readers = new Set<() => boolean>()
    let presentation: MobileConversationPresentation | undefined
    super({
      ...options,
      transcript: {
        ...options.transcript,
        retainHistory: () => [...readers].some((read) => read()),
      },
      onTranscriptChange: (change) => {
        presentation?.apply(this.graph.rowPublication)
        options.onTranscriptChange?.(change)
      },
    })
    this.readers = readers
    this.presentation = presentation = new MobileConversationPresentation(
      this.graph,
      shapeMobileChatRow,
      (id) => this.graph.itemPosition(id),
      {
        collapseContext: presentationOptions.collapseContext,
        hiddenQuestionId: presentationOptions.hidePendingQuestion
          ? () => this.graph.pendingQuestionId
          : undefined,
      },
    )
  }

  /** The streamed turn as the phone draws it: the engine's preview, already
   *  without rows whose finished item is in the window (POD-9049), in its order.
   *  A thought being written is a row too (POD-9068). */
  @lazy({ equals: compareShallow }) get previewRows(): readonly TurnPreviewMember[] {
    const preview = this.preview
    if (!preview) return []
    const items = preview.items.filter((item) => DRAWN_PREVIEW_KINDS.has(item.kind))
    return buildTurnPreviewMembers(
      items.length === preview.items.length ? preview : { ...preview, items },
    ).filter(
      (row) =>
        row.block.item.role === 'assistant' ||
        row.block.item.role === 'tool' ||
        row.block.item.role === 'thinking',
    )
  }

  /** The agent is still writing: false while every drawn row is only held
   *  text waiting for its finished item. */
  @lazy get previewWorking(): boolean {
    return this.preview?.working ?? false
  }

  /** There is streamed text on screen. Changes when text starts or ends, not
   *  per frame. */
  @lazy get hasPreviewText(): boolean {
    return this.previewRows.some((row) => row.block.item.role === 'assistant')
  }

  addReader(retainHistory: () => boolean): () => void {
    this.readers.add(retainHistory)
    return () => {
      this.readers.delete(retainHistory)
    }
  }

  override dispose(): void {
    this.readers.clear()
    this.presentation.dispose()
    super.dispose()
  }
}
