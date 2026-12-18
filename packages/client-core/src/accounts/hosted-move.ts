import type { OutboxRecord } from '@podium/sync/outbox'
import type { OutboxEntry } from '../outbox'
import type { ClientPrincipal } from '../principal'

export interface HostedMove {
  source: string
  movedTo: string
  workspaceId: string
}

// The HTTP status probe is owned by a signed-in runtime or saved profile.
// No navigation, redirects, query overrides or socket payloads can supply the destination.
export function readHostedMove(
  origin: string,
  response: Response,
  body: unknown,
): HostedMove | undefined {
  if (response.status !== 410 || response.redirected || !response.url) return
  let source: URL
  try {
    source = new URL(origin)
    if (new URL(response.url).origin !== origin) return
  } catch {
    return
  }
  if (
    source.origin !== origin ||
    (source.protocol !== 'https:' &&
      !(
        source.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname)
      ))
  )
    return
  if (!body || typeof body !== 'object') return
  const { error, movedTo, workspaceId } = body as Record<string, unknown>
  if (
    error !== 'workspace-moved' ||
    typeof movedTo !== 'string' ||
    movedTo === origin ||
    typeof workspaceId !== 'string' ||
    !/^[\w-]{1,128}$/.test(workspaceId)
  )
    return
  let target: URL
  try {
    target = new URL(movedTo)
  } catch {
    return
  }
  if (target.protocol !== 'https:' || target.origin !== movedTo) return
  return { source: origin, movedTo, workspaceId }
}

// Text only. A sent message could already have reached the server when the link
// broke. Never replay a mutation or a draft revision against the new feed.
export interface MoveText {
  memberId: string
  workspaceId: string
  drafts: string[]
  queued: string[]
}

export function keepMoveText(
  memberId: string,
  workspaceId: string,
  drafts: Iterable<string>,
  pending: readonly (Pick<OutboxEntry, 'kind' | 'input'> | OutboxRecord)[],
): MoveText {
  const queued: string[] = []
  for (const entry of pending) {
    if ('command' in entry) {
      // A cold start sees the durable representation of this member's outbox.
      if (!['queued', 'sending', 'accepted'].includes(entry.state)) continue
      if (
        entry.command.name !== 'sessions.sendText' &&
        entry.command.name !== 'sessions.resumeAndSend'
      )
        continue
    } else if (entry.kind !== 'sendText' && entry.kind !== 'resumeAndSend') continue
    const text = (entry.input as { text?: unknown } | null)?.text
    if (typeof text === 'string' && text) queued.push(text)
  }
  return {
    memberId,
    workspaceId,
    drafts: [...drafts].filter((text) => typeof text === 'string' && text.length > 0),
    queued,
  }
}

export function moveTextFor(value: unknown, principal: ClientPrincipal): MoveText | undefined {
  const saved = value as Partial<MoveText> | null
  if (
    !principal.syncBoundaryId ||
    saved?.memberId !== principal.userId ||
    saved.workspaceId !== principal.syncBoundaryId
  )
    return
  if (
    ![saved.drafts, saved.queued].every(
      (items) => Array.isArray(items) && items.every((item) => typeof item === 'string'),
    )
  )
    return
  return saved as MoveText
}

export const MOVE_COPY = {
  title: 'This workspace moved to Podium Cloud',
  confirm: 'Switch and sign in',
  text: 'You can copy your drafts and queued messages after signing in. Nothing sends automatically. Attachments stay behind.',
}
