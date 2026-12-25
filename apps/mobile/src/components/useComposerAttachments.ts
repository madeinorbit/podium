import {
  type ComposerAttachment,
  updateFirstTaskDraftAttachments,
} from '@podium/client-core/first-task-draft'
import { randomUUID } from '@podium/client-core/id'
import { useClientRuntime } from '@podium/client-core/react'
import type { UiState } from '@podium/client-core/ui-state'
import type { SessionId } from '@podium/model'
import type { RuntimeAttachmentRef } from '@podium/protocol/daemon'
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { Platform } from 'react-native'
import { useTrpc } from '../client/hooks'
import { mobilePlanLimitCopy } from '../client/plan-limits'
import {
  createAttachmentSessionResolver,
  uploadWithResolvedSession,
} from '../lib/attachment-session'
import {
  canPasteMedia,
  canPickFiles,
  type PickedFile,
  pasteMedia,
  startPick,
} from '../lib/composer-media'
import { pickedFileReady } from '../lib/composer-media-types'

/**
 * THE PROMPT'S ATTACHMENTS, on the phone.
 *
 * The composer could take words and nothing else: a screenshot of the thing you
 * are asking about — the single most useful thing to hand an agent from a phone,
 * where taking one is a two-button gesture — had no way in at all. This is the
 * state machine behind each chip (`uploading` → `ready` | `failed`), the phone
 * twin of `apps/web/src/features/chat/use-attachments.ts`.
 *
 * A CHIP IS NOT A MESSAGE. Bytes go up as soon as they arrive, so the upload has
 * usually finished by the time the prompt is written; `ready()` then hands the
 * send the absolute paths to prefix. Sending while an upload is still in flight
 * is refused rather than raced — a path that does not exist yet is worse than a
 * moment's wait.
 *
 * The upload payload carries no actor and no owner: an uploaded file inherits
 * its session's owner and grants like every other child of a session
 * (doc §3.1.2, inheritance on create).
 */

export type { ComposerAttachment } from '@podium/client-core/first-task-draft'

export interface ComposerAttachmentsApi {
  attachments: ComposerAttachment[]
  /** True from intake through upload, including before React paints the chip. */
  uploading: boolean
  /** Present only where the platform has a route for it; the composer hides the
   *  control rather than offering one that does nothing. */
  pick?: () => void
  /** Native's explicit clipboard read, absent on the web (where the paste event
   *  covers the same gesture without a control). */
  paste?: () => void
  /** Wired by the composer to its own text node: a browser paste or drop. */
  accept: (files: PickedFile[]) => void
  /** Reserve a chip now; serialize preparation, reads and upload for every source. */
  fromSource: (source: () => Promise<PickedFile[]>) => void
  remove: (id: string) => void
  /** Upload a refused file again, while this page still holds its bytes. */
  retry?: { has: (id: string) => boolean; run: (id: string) => void }
  clear: () => void
  /** The uploaded files ready to ride into the prompt, in the order attached. */
  ready: () => SentAttachment[]
}

/**
 * One attachment as the SEND sees it: the path the agent will read, and the
 * local preview the operator has already been looking at.
 *
 * The preview travels with the path deliberately. The optimistic bubble could
 * fetch the uploaded file back from the server to show a thumbnail, but that is
 * a round trip (and an auth hop) for bytes this device is already holding — and
 * until it lands the operator sees a grey chip with a UUID on it where their
 * photo should be.
 */
export interface SentAttachment {
  /** Set when the file is already on the agent's machine; its path then rides
   *  the prompt text. Absent for a held upload, which travels as `ref`. */
  path?: string
  ref?: RuntimeAttachmentRef
  /** A local data URI, or '' for a file with no preview. */
  previewUri: string
  name: string
}

/**
 * THE CHIPS A CHAT IS STILL HOLDING (web). Leaving a chat unmounts its composer;
 * the typed words come back from the session's draft, and the files picked with
 * them used to be gone. They stay here, by session, while the page is open. An
 * upload that ends while nobody looks still lands on its chip.
 *
 * They belong to one signed-in person: a runtime is built per person and
 * retired on sign-out, so its chips go with it and the next person has none. A
 * chat that holds nothing leaves no entry behind; phone pages die of memory.
 */
interface HeldChips {
  list: ComposerAttachment[]
  /** The bytes of refused files, for "Try again". Dropped with the chip. */
  readonly files: Map<string, PickedFile & { dataBase64: string }>
  /** Repaints the composers showing it: a task and its chat can both be open. */
  readonly shownBy: Set<() => void>
}
const noChips = (): HeldChips => ({ list: [], files: new Map(), shownBy: new Set() })
const heldChips = new WeakMap<object, Map<string, HeldChips>>()

/** The chats this person's runtime holds chips for, by session. */
export function heldChipsOf(runtime: object): Map<string, HeldChips> {
  const known = heldChips.get(runtime)
  if (known) return known
  const chats = new Map<string, HeldChips>()
  heldChips.set(runtime, chats)
  return chats
}

function chipsOf(chats: Map<string, HeldChips>, sessionId: string): HeldChips {
  const known = chats.get(sessionId)
  if (known) return known
  const held = noChips()
  chats.set(sessionId, held)
  return held
}

/** A chip's name until its source has said what it is. */
export const UNNAMED_ATTACHMENT = 'Attachment'

export function useComposerAttachments(
  sessionId: SessionId | undefined,
  options: {
    prepareSession?: () => Promise<SessionId>
    /** Testable platform seam; production uses the native/web picker module. */
    pickMedia?: () => Promise<PickedFile[]>
    /** The New Task composer holds uploads until sessions.create claims them. */
    destination?: 'session' | 'issue'
    /** New Task reads its chips from the shared draft in device state. */
    draft?: {
      attachments: ComposerAttachment[]
      uiState: Pick<UiState, 'get' | 'set'>
    }
  } = {},
): ComposerAttachmentsApi {
  const trpc = useTrpc()
  // A New Task composer has a draft of its own, or no session yet: it keeps its
  // chips itself.
  const [own] = useState(noChips)
  const inChat =
    Platform.OS === 'web' &&
    !options.draft &&
    !options.prepareSession &&
    options.destination !== 'issue'
  const chats = heldChipsOf(useClientRuntime())
  const chat = inChat ? sessionId : undefined
  const held = chat ? chipsOf(chats, chat) : own
  const [, repaint] = useReducer((count: number) => count + 1, 0)
  const shown = held.list
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shown` is this mount's paint, compared once for an upload that ended in between.
  useEffect(() => {
    held.shownBy.add(repaint)
    // The last composer to leave may have dropped the entry since the render.
    if (chat) chats.set(chat, held)
    if (held.list !== shown) repaint()
    return () => {
      held.shownBy.delete(repaint)
      if (chat && held.shownBy.size === 0 && held.list.length === 0) chats.delete(chat)
    }
  }, [held])
  const attachments = options.draft?.attachments ?? shown
  const draftRef = useRef(options.draft)
  draftRef.current = options.draft
  // The send reads paths at the instant of the press, and `ready()` must not be
  // a stale closure over the render that created the callback.
  const latest = useRef(attachments)
  latest.current = attachments
  const changeAttachments = useCallback(
    (change: (current: ComposerAttachment[]) => ComposerAttachment[]) => {
      const draft = draftRef.current
      const next = draft
        ? updateFirstTaskDraftAttachments(draft.uiState, change)
        : change(held.list)
      latest.current = next
      // The draft is device state; its subscription repaints the chips.
      if (draft) return
      held.list = next
      for (const id of held.files.keys())
        if (!next.some((file) => file.id === id)) held.files.delete(id)
      for (const show of held.shownBy) show()
    },
    [held],
  )
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const prepareRef = useRef(options.prepareSession)
  prepareRef.current = options.prepareSession
  const pickMediaRef = useRef(options.pickMedia)
  pickMediaRef.current = options.pickMedia
  // Every picker result joins one composer-owned queue. Serializing within a
  // single selection is insufficient: a second Photos/Files choice can arrive
  // while the first upload still owns a full base64 payload.
  const uploadQueueRef = useRef<Promise<void>>(Promise.resolve())
  // Native pickers perform their filesystem/base64 read before `accept`. Keep
  // the whole pick → read → upload lifecycle serial too, otherwise two rapid
  // taps could build two full encoded batches before either reached the upload
  // queue above.
  const intakeQueueRef = useRef<Promise<void>>(Promise.resolve())
  const resolverRef = useRef<(() => Promise<SessionId>) | null>(null)
  const resolverBindingRef = useRef<SessionId | undefined>(sessionId)
  if (!resolverRef.current || resolverBindingRef.current !== sessionId) {
    // therefore the resolver generation: promise/cache sharing is correct only
    // until the screen publishes a cleared or replacement binding.
    resolverBindingRef.current = sessionId
    resolverRef.current = createAttachmentSessionResolver(
      () => sessionRef.current,
      () => {
        const prepare = prepareRef.current
        if (!prepare)
          return Promise.reject(new Error('No session is available for this attachment.'))
        return prepare()
      },
    )
  }

  const upload = useCallback(
    async (id: string, file: PickedFile & { dataBase64: string }, targetSessionId: SessionId) => {
      try {
        const result = await trpc.sessions.uploadImage.mutate({
          sessionId: targetSessionId,
          filename: file.name,
          mimeType: file.mimeType,
          dataBase64: file.dataBase64,
          // Held on the server when it does not know the session yet: a chat opens
          // while its start is still on the way there. A known one ignores this.
          ...(options.destination === 'issue' || inChat ? { pending: true as const } : {}),
        })
        if (result && 'refusal' in result) {
          throw new Error(result.refusal.detail ?? 'This file could not be attached.')
        }
        if (!result || !('path' in result)) throw new Error('upload refused')
        // A held upload answers its ref with no path (POD-2148). Otherwise an
        // empty path is a refusal wearing a success shape — the daemon answers
        // `{ path: '' }` when nothing answered in time.
        const ref = 'attachment' in result ? result.attachment : undefined
        if (!result.path && !ref) {
          throw new Error('upload refused')
        }
        changeAttachments((prev) =>
          prev.map((a) =>
            a.id === id ? { ...a, path: result.path || undefined, ref, state: 'ready' } : a,
          ),
        )
      } catch (error) {
        const limit = await mobilePlanLimitCopy(error, trpc) // plan_limit_reached for phone uploads.
        if (Platform.OS === 'web') held.files.set(id, file)
        const message = limit?.message ?? (error instanceof Error ? error.message : String(error))
        changeAttachments((prev) =>
          prev.map((a) =>
            a.id === id
              ? {
                  ...a,
                  state: 'failed',
                  error: message,
                  upgradeUrl: limit?.upgradeUrl,
                  planLimitReached: Boolean(limit),
                }
              : a,
          ),
        )
      }
    },
    [trpc, options.destination, inChat, changeAttachments, held],
  )

  const startUploads = useCallback(
    (ready: { id: string; file: PickedFile & { dataBase64: string } }[]) => {
      const resolveSession = resolverRef.current as () => Promise<SessionId>
      uploadQueueRef.current = uploadQueueRef.current
        .then(() =>
          uploadWithResolvedSession(ready, resolveSession, (entry, targetSessionId) =>
            upload(entry.id, entry.file, targetSessionId),
          ),
        )
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          const ids = new Set(ready.map((entry) => entry.id))
          changeAttachments((prev) =>
            prev.map((attachment) =>
              ids.has(attachment.id)
                ? { ...attachment, state: 'failed', error: message }
                : attachment,
            ),
          )
        })
    },
    [upload, changeAttachments],
  )

  // Asked of the chips themselves: the chat may be open again in another
  // composer, and a file removed there is no longer wanted here.
  const wanted = useCallback(
    (id: string) => (draftRef.current ? latest.current : held.list).some((file) => file.id === id),
    [held],
  )

  const accept = useCallback(
    (files: PickedFile[], reservationId?: string) => {
      // Removing or clearing a pending chip cancels its eventual result too.
      if (reservationId && !wanted(reservationId)) return
      if (files.length === 0 && !reservationId) return
      const added = files.map((file) => ({
        chip: {
          id: `att-${randomUUID()}`,
          name: file.name,
          previewUri: file.previewUri,
          ...(file.size === undefined ? {} : { size: file.size }),
          state: pickedFileReady(file) ? ('uploading' as const) : ('failed' as const),
          ...(file.error ? { error: file.error } : {}),
        },
        file,
      }))
      const chips = added.map((entry) => entry.chip)
      changeAttachments((prev) =>
        reservationId
          ? prev.flatMap((file) => (file.id === reservationId ? chips : [file]))
          : [...prev, ...chips],
      )
      const ready = added.flatMap((entry) =>
        pickedFileReady(entry.file) ? [{ id: entry.chip.id, file: entry.file }] : [],
      )
      if (ready.length > 0) startUploads(ready)
    },
    [wanted, startUploads, changeAttachments],
  )

  const retryUpload = useCallback(
    (id: string) => {
      const file = held.files.get(id)
      if (!file) return
      held.files.delete(id)
      changeAttachments((prev) =>
        prev.map((a) => (a.id === id ? { ...a, state: 'uploading', error: undefined } : a)),
      )
      startUploads([{ id, file }])
    },
    [held, changeAttachments, startUploads],
  )

  const fromSource = useCallback(
    (source: () => Promise<PickedFile[]>) => {
      const reservationId = `att-${randomUUID()}`
      changeAttachments((prev) => [
        ...prev,
        {
          id: reservationId,
          name: UNNAMED_ATTACHMENT,
          previewUri: '',
          state: 'uploading',
        },
      ])
      intakeQueueRef.current = intakeQueueRef.current.then(async () => {
        if (!wanted(reservationId)) return
        try {
          accept(await source(), reservationId)
        } catch (error) {
          accept(
            [
              {
                name: UNNAMED_ATTACHMENT,
                mimeType: 'application/octet-stream',
                previewUri: '',
                error: error instanceof Error ? error.message : String(error),
              },
            ],
            reservationId,
          )
        }
        // `accept` updates the ref synchronously. Waiting here keeps the next
        // picker read behind this batch's upload and its retained base64 bytes.
        await uploadQueueRef.current
      })
    },
    [wanted, accept, changeAttachments],
  )

  return {
    attachments,
    get uploading() {
      return latest.current.some((a) => a.state === 'uploading')
    },
    ...(canPickFiles ? { pick: () => fromSource(pickMediaRef.current ?? startPick('files')) } : {}),
    ...(canPasteMedia ? { paste: () => fromSource(pasteMedia) } : {}),
    accept,
    fromSource,
    ...(Platform.OS === 'web'
      ? { retry: { has: (id: string) => held.files.has(id), run: retryUpload } }
      : {}),
    remove: useCallback(
      (id: string) => changeAttachments((prev) => prev.filter((a) => a.id !== id)),
      [changeAttachments],
    ),
    clear: useCallback(() => changeAttachments(() => []), [changeAttachments]),
    ready: useCallback(
      () =>
        latest.current
          .filter((a) => a.state === 'ready' && (a.path || a.ref))
          .map((a) => ({
            ...(a.path ? { path: a.path } : {}),
            ...(a.ref ? { ref: a.ref } : {}),
            previewUri: a.previewUri,
            name: a.name,
          })),
      [],
    ),
  }
}
