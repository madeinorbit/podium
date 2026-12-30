/** Database fixtures shared by the focused reaction and Core-process tests. */
import {
  actorUser,
  asMachineId,
  asSessionId,
  asThreadId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { SESSION_PHASE_EVENT } from '../modules/sessions/activity-history'
import type { SessionRow, SessionStore } from '../store'
import { newCredentialId } from '../store/credentials'
import { seedSessionRow } from './session-row-seed'

export const FOLLOW_UP_REPO = '/session-follow-ups'
export const FOLLOW_UP_AT = '2026-12-01T00:00:00.000Z'

export function followUpSessionRow(id: string, machineId: string, owner: string): SessionRow {
  return {
    id: asSessionId(id),
    ownerUserId: asUserId(owner),
    agentKind: 'claude-code',
    cwd: FOLLOW_UP_REPO,
    title: 'Session follow-ups',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    durableLabel: `podium-${id}`,
    createdAt: FOLLOW_UP_AT,
    finalActivityAt: FOLLOW_UP_AT,
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: asMachineId(machineId),
  }
}

/**
 * A live session row on its machine, owned by the first administrator: what a session's asks
 * read in their write transaction (POD-8108).
 */
export async function seedLiveSession(
  store: SessionStore,
  sessionId: string,
  machineId = 'machine-live-session',
  owner: UserId = firstAdminMemberId(),
): Promise<void> {
  await store.machines.upsertMachine({
    id: asMachineId(machineId),
    name: machineId,
    hostname: machineId,
    tokenHash: machineId,
    ownerUserId: owner,
  })
  await seedSessionRow(store, fixtureWriteScope(), followUpSessionRow(sessionId, machineId, owner))
}

export async function seedSessionFollowUps(
  store: SessionStore,
  sessionId: SessionId,
): Promise<void> {
  const session = await store.sessions.getSession(sessionId)
  if (session === undefined) throw new Error('test session missing')
  const repoId = await store.repos.resolveRepoIdForPath(FOLLOW_UP_REPO, session.machineId)
  await store.locks.upsertLock({
    repoId,
    name: sessionId,
    holderSessionId: sessionId,
    holderIssueId: null,
    holderLabel: 'session',
    note: null,
    acquiredAt: FOLLOW_UP_AT,
    expiresAt: '2099-12-01T00:00:00.000Z',
  })
  await store.interactions.insert({
    id: `ask-${sessionId}`,
    sessionId,
    kind: 'question',
    payload: { v: 1, questions: [] },
    source: 'hook',
    answerable: 'keystroke-emulated',
    fingerprint: `question-${sessionId}`,
    askedAt: FOLLOW_UP_AT,
  })
  await store.events.appendEvent({
    ts: FOLLOW_UP_AT,
    kind: SESSION_PHASE_EVENT,
    subject: sessionId,
    payload: { phase: 'working', from: null },
  })
}

export async function sessionFollowUpRows(store: SessionStore, sessionId: SessionId) {
  return {
    locks: await store.locks.listLocksHeldBySession(sessionId),
    waits: await store.locks.listWaitsBySession(sessionId),
    interaction: await store.interactions.get(`ask-${sessionId}`),
    activity: await store.events.listEventsSince(0, {
      kinds: [SESSION_PHASE_EVENT],
      subject: sessionId,
    }),
    conversation: await store.concertmaster.tail(sessionId, 20),
  }
}

export async function seedPersonMessage(
  store: SessionStore,
  sessionId: SessionId,
): Promise<string> {
  const row = await store.sessions.getSession(sessionId)
  if (row === undefined || row.ownerUserId === undefined)
    throw new Error('test session owner missing')
  await seedSessionRow(store, fixtureWriteScope(), { ...row, concertmaster: true })
  const settings = await store.settings.getSettings()
  await store.settings.setSettings({
    ...settings,
    experimental: { ...settings.experimental, concertmaster: true },
  })
  const id = `person-${sessionId}`
  await store.messages.addMessage(fixtureWriteScope(), {
    id,
    threadId: asThreadId(id),
    inReplyTo: null,
    fromKind: 'operator',
    fromSession: null,
    attribution: { actor: actorUser(row.ownerUserId), onBehalfOf: null },
    fromName: null,
    fromIssue: null,
    toKind: 'session',
    toId: sessionId,
    kind: 'message',
    urgency: 'next-turn',
    lifecycle: 'wait',
    body: 'A confirmed person message',
    expiresAt: null,
    // Fresh, not FOLLOW_UP_AT: housekeeping's message expiry ages a stored message from its
    // creation, and would expire a back-dated one before the test confirms it.
    createdAt: new Date().toISOString(),
    deliveryStatus: 'stored',
    deliveredAt: null,
    deliveredTo: null,
    ackedBy: null,
    hop: 0,
    clampedFrom: null,
    remindedAt: null,
    expectsResponse: false,
  })
  return id
}

/**
 * A sign-in attempt whose terminal is `sessionId`, on `machineId` (saved here when missing), as
 * the person sees it once the terminal started: `waiting-for-person`, in a home that was there
 * before, so its end asks for no removal (POD-7810). Answers the attempt's id.
 */
export async function seedSignInTerminal(
  store: SessionStore,
  sessionId: SessionId,
  machineId: string,
): Promise<string> {
  const owner = (await store.users.earliestAdmin())?.id
  if (owner === undefined) throw new Error('test store has no administrator')
  if ((await store.machines.getMachine(asMachineId(machineId))) === undefined) {
    await store.machines.upsertMachine({
      id: asMachineId(machineId),
      name: machineId,
      hostname: machineId,
      tokenHash: machineId,
      ownerUserId: asUserId(owner),
    })
  }
  const now = Date.now()
  const id = `signin_${sessionId}`
  const saved = await store.credentialSignInAttempts.insertOrOpen({
    id,
    credentialId: newCredentialId(),
    renews: false,
    userId: asUserId(owner),
    machineId: asMachineId(machineId),
    credentialType: 'anthropic.claude-login',
    harness: 'claude-code',
    label: null,
    expiresAt: now + 10 * 60_000,
    now,
  })
  if (saved?.inserted !== true) throw new Error('test sign-in attempt was not saved')
  if (!(await store.credentialSignInAttempts.homeReady(id, `home-${sessionId}`, false, now)))
    throw new Error('test sign-in attempt has no home')
  if (!(await store.credentialSignInAttempts.sessionStarted(id, sessionId, now)))
    throw new Error('test sign-in attempt has no terminal')
  return id
}

export type CoreSessionFollowUpOp =
  | { op: 'seedFollowUps' | 'readFollowUps' | 'seedPersonMessage'; sessionId: string }
  | { op: 'confirmPersonMessage'; sessionId: string; messageId: string }
  | { op: 'seedSignInTerminal'; sessionId: string; machineId: string }
  | { op: 'readSignInAttempt'; attemptId: string }

export async function coreSessionFollowUp(
  store: SessionStore,
  op: CoreSessionFollowUpOp,
): Promise<unknown> {
  if (op.op === 'readSignInAttempt')
    return (await store.credentialSignInAttempts.get(op.attemptId)) ?? null
  const sessionId = asSessionId(op.sessionId)
  if (op.op === 'seedSignInTerminal')
    return await seedSignInTerminal(store, sessionId, op.machineId)
  if (op.op === 'seedFollowUps') {
    await seedSessionFollowUps(store, sessionId)
    return null
  }
  if (op.op === 'seedPersonMessage') return await seedPersonMessage(store, sessionId)
  if (op.op === 'confirmPersonMessage') {
    await store.messages.markDispatched(fixtureWriteScope(), op.messageId, sessionId, FOLLOW_UP_AT)
    return await store.messages.markDelivered(
      fixtureWriteScope(),
      op.messageId,
      sessionId,
      FOLLOW_UP_AT,
    )
  }
  return await sessionFollowUpRows(store, sessionId)
}
