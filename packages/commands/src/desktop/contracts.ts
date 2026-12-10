/**
 * THE DESKTOP COMMAND — `desktop.act` (POD-7526): the person's side of a
 * Concertmaster's virtual desktop.
 *
 * A Concertmaster session can have a Linux desktop on its machine, which its
 * agent drives (`podium desktop …`, the relay's own `desktop.act` arm) and its
 * person watches on the `session.desktop` topic. This command is what the
 * person does to it from the Concertmaster tab: start it, stop it, take over,
 * hand back, and send their own pointer and keys while they have taken over.
 *
 * IT WRITES NOTHING SYNCED. Each call is a request to the session's daemon,
 * answered with the desktop's state; the desktop lives on that machine and ends
 * with the session. So it takes the plain path (ADR 12 D8), like
 * `hosts.reclaimInventory`: a mutation on the wire because it places work on
 * owned compute, an action graded `write` because it changes what runs there.
 */

import { SessionIdField } from '@podium/model'
import { DesktopAction } from '@podium/protocol'
import { z } from 'zod'
import type {
  AttributionPolicy,
  CommandContract,
  DeliveryPolicy,
  ErrorConsistency,
  RedactionPolicy,
  TransportTag,
} from '../contract'

/** `trpc` alone: the Concertmaster tab. The agent's side is the relay's own arm. */
const SERVED_ON: readonly TransportTag[] = ['trpc']

export const desktopActInput = z.object({ sessionId: SessionIdField, action: DesktopAction })
export type DesktopActInput = z.infer<typeof desktopActInput>

export const desktopActContract = {
  name: 'desktop.act',
  version: 1,
  visibility: 'personal',
  input: desktopActInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'session',
    confirmation: 'none',
    rationale:
      "A session's desktop is part of driving that session, so the gate is the session's: only " +
      'the person it works for may start, stop, take over or type into it (POD-6283), checked live ' +
      'in the handler with `mayReachSession`. It needs the `concertmaster` feature and the mark on ' +
      'the session. `write` because it changes what runs on the machine, though nothing is stored.',
    machineVerb: 'use',
  },
  exposure: SERVED_ON,
  delivery: {
    class: 'online-only',
    outboxReconciliation:
      'NEVER queued: a click or a key replayed after an outage lands on a screen nobody is looking ' +
      'at. A dropped call is the correct outcome.',
    applyTimeReauthorization:
      'Re-authorized on every call against the session owner at that moment; nothing is cached.',
  } satisfies DeliveryPolicy,
  redaction: {
    reviewed: true,
    inputPaths: [],
    outputPaths: [],
    note:
      "The input carries the person's own keystrokes for their own desktop; the answer is the " +
      "desktop's state (display number, size). Neither is logged by the command, and both stay " +
      "between the session's own person and its machine.",
  } satisfies RedactionPolicy,
  ownership: {
    creates: [],
    note: 'Starts or drives a process on the session machine; stores nothing and mints no entity.',
  },
  attribution: {
    actor: 'from-capability',
    onBehalfOf: 'from-delegation',
    wirePlacement: 'separate-field',
    reservedWireKeys: ['actor', 'onBehalfOf'],
    rationale:
      'Work on owned compute, so who asked is an accountability fact although no row records it: ' +
      'the gate is per principal.',
  } satisfies AttributionPolicy,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: true,
    note:
      'Another member\'s session answers "unknown session", as a missing one does. An offline ' +
      'machine or a machine without Xvfb is answered in the desktop state instead, because the ' +
      'person needs to know which of the two to fix.',
  } satisfies ErrorConsistency,
  conflict: 'n/a',
} as const satisfies CommandContract<typeof desktopActInput>

export const desktopFrameInput = z.object({ sessionId: SessionIdField })
export type DesktopFrameInput = z.infer<typeof desktopFrameInput>

/**
 * `desktop.frame` (POD-7702): the newest picture of the screen, for the person
 * watching it. The `session.desktop` topic names the newest picture; the viewer
 * fetches it here, one at a time, so a real screen (hundreds of KB of PNG)
 * travels over HTTP instead of the socket's lossy budget, which it never fit.
 */
export const desktopFrameContract = {
  ...desktopActContract,
  name: 'desktop.frame',
  input: desktopFrameInput,
  policy: {
    ...desktopActContract.policy,
    action: 'read',
    rationale:
      "Reads the newest picture of a session's screen, which the server already holds while its " +
      'person watches; nothing goes to the machine and nothing changes. Graded `read` for that, ' +
      'on the wire as a mutation like `desktop.act` because the gate is the same: only the ' +
      "session's own person (`mayReachSession`), with the `concertmaster` feature on and the mark " +
      'on the session.',
  },
  delivery: {
    class: 'online-only',
    outboxReconciliation:
      'NEVER queued: a picture fetched after an outage is an old screen. The viewer asks again ' +
      'for the newest one.',
    applyTimeReauthorization:
      'Re-authorized on every call against the session owner at that moment; nothing is cached.',
  } satisfies DeliveryPolicy,
  redaction: {
    reviewed: true,
    inputPaths: [],
    outputPaths: [],
    note:
      "The answer is a picture of the person's own desktop. It is not logged, and only the " +
      "session's own person may fetch it.",
  } satisfies RedactionPolicy,
  ownership: { creates: [], note: 'Reads a picture the server holds; stores nothing.' },
} as const satisfies CommandContract<typeof desktopFrameInput>

export const DESKTOP_CONTRACTS = {
  act: desktopActContract,
  frame: desktopFrameContract,
} as const

export type DesktopContractName = keyof typeof DESKTOP_CONTRACTS
