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

import { MachineIdField, SessionIdField } from '@podium/model'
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

export const desktopBrowserInput = z.object({ machineId: MachineIdField })
export type DesktopBrowserInput = z.infer<typeof desktopBrowserInput>

/**
 * `desktop.browser` (POD-7732): how many sites the caller is signed in to in
 * their own kept desktop browser on a machine, for the Browser row of the
 * machine's settings. The count is the machine's fact, read through its daemon
 * from the provider's desktop component; nothing is stored.
 */
export const desktopBrowserContract = {
  ...desktopActContract,
  name: 'desktop.browser',
  input: desktopBrowserInput,
  policy: {
    action: 'read',
    roleFloor: 'member',
    resource: 'machine',
    confirmation: 'none',
    rationale:
      "Reads the caller's OWN sign-ins on a machine they may use. The person key is always the " +
      "caller's, never an input, so nobody can name another person's home; a caller without `use` " +
      'on the machine, an admin included, is answered as for an unknown machine. Graded `read`; on ' +
      'the wire as a mutation like `desktop.frame` because it asks the machine.',
    machineVerb: 'use',
  },
  delivery: {
    class: 'online-only',
    outboxReconciliation: 'NEVER queued: an old count is no answer. The view asks again.',
    applyTimeReauthorization:
      "Re-authorized on every call against the caller's machine access at that moment.",
  } satisfies DeliveryPolicy,
  redaction: {
    reviewed: true,
    inputPaths: [],
    outputPaths: [],
    note: 'The answer is a count of sites; no site names, cookie names or values leave the machine.',
  } satisfies RedactionPolicy,
  ownership: { creates: [], note: "Reads the machine's count; stores nothing." },
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: true,
    note:
      'A machine the caller may not use answers "unknown machine", as a missing one does. An ' +
      'offline or older machine is a state of the answer instead.',
  } satisfies ErrorConsistency,
} as const satisfies CommandContract<typeof desktopBrowserInput>

/**
 * `desktop.clearBrowser` (POD-7732): Clear sign-ins. Quits the caller's
 * browsers on the machine normally and deletes their kept profile and its
 * copies; answers the count after it.
 */
export const desktopClearBrowserContract = {
  ...desktopBrowserContract,
  name: 'desktop.clearBrowser',
  policy: {
    ...desktopBrowserContract.policy,
    action: 'write',
    confirmation: 'confirm',
    rationale:
      "Deletes the caller's OWN kept browser profile on a machine they may use, after the " +
      "confirm in the view. The same gate as `desktop.browser`: the key is always the caller's, " +
      'and anyone without `use` on the machine, an admin included, is answered as for an unknown ' +
      'machine.',
  },
  delivery: {
    class: 'online-only',
    outboxReconciliation:
      'NEVER queued: clearing sign-ins later, after the person may have signed in again, would ' +
      'surprise them. A dropped call is the correct outcome; they press Clear again.',
    applyTimeReauthorization:
      "Re-authorized on every call against the caller's machine access at that moment.",
  } satisfies DeliveryPolicy,
  ownership: { creates: [], note: "Deletes the caller's profile on the machine; stores nothing." },
} as const satisfies CommandContract<typeof desktopBrowserInput>

export const DESKTOP_CONTRACTS = {
  act: desktopActContract,
  frame: desktopFrameContract,
  browser: desktopBrowserContract,
  clearBrowser: desktopClearBrowserContract,
} as const

export type DesktopContractName = keyof typeof DESKTOP_CONTRACTS
