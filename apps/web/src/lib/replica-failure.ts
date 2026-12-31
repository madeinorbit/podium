/**
 * WHY THE BOOT GATE FAILED, AND WHAT TO SAY ABOUT IT.
 *
 * The gate used to report one string — "authenticated account is unavailable" —
 * for six unrelated situations, and `AppShell` printed that string as the whole
 * explanation. Half of them are not even faults: a browser with no session is a
 * sign-in, and a server still coming up clears itself.
 *
 * So the gate classifies instead of stringifying. The cause decides WHICH screen
 * the operator gets (sign-in, still-starting, or a real failure), and the copy
 * below is the sentence they are owed; the raw string survives as `detail`, for
 * whoever will file the bug [POD-1304].
 */

import type { ReplicaFailure } from '@podium/client-core/replica-assembly'
import { workspaceSlug } from '@podium/client-core/router'
import { httpsRequiredRefusal } from '@podium/protocol'

export type { ReplicaFailure } from '@podium/client-core/replica-assembly'
export {
  classifyAuthStatus,
  ReplicaGateError,
  replicaFailureOf,
} from '@podium/client-core/replica-assembly'

/** A field in the console panel: the machine's own account of what it tried. */
export interface FailureField {
  readonly label: string
  readonly value: string
  /** `command` renders with a shell prompt; `fault` renders in the alert ink. */
  readonly tone?: 'plain' | 'command' | 'fault'
}

export interface FailureCopy {
  /** Mono eyebrow above the headline — the fault's category, not a sentence. */
  readonly eyebrow: string
  /** Two short lines. Rendered with a break where the newline is. */
  readonly headline: string
  /** The sentence the operator is owed: what happened, and what would fix it. */
  readonly prose: string
  readonly fields: readonly FailureField[]
  /** Shown in the alert ink under the fields, when the screen clears itself. */
  readonly reassurance?: string
  /** True when the gate should keep re-probing behind the screen. */
  readonly selfClearing?: boolean
}

const STILL_STARTING: Record<string, { headline: string; prose: string; next: string }> = {
  setup_required: {
    headline: 'Podium has not\nbeen set up yet.',
    prose:
      'The server is running, but it has no configuration to open a board with — so it cannot say who you are. Finish setup on the host and this screen clears itself.',
    next: 'podium setup',
  },
  restart_required: {
    headline: 'Podium is running\nthe old settings.',
    prose:
      'Your setup was saved, but this server process started before it and is still running the previous configuration. Restart Podium on the host and this screen clears itself.',
    next: 'podium restart',
  },
}

/**
 * The operator-facing account of a failure.
 *
 * Every line here is addressed to a person: what Podium was doing, what stopped
 * it, and the one thing that would change the outcome. Nothing in this function
 * prints an exception — that is `detail`'s job, behind the disclosure.
 */
export function describeReplicaFailure(
  failure: ReplicaFailure,
  context: { readonly endpoint: string },
): FailureCopy {
  const target: FailureField = { label: 'Server', value: context.endpoint }
  switch (failure.kind) {
    case 'boot-stalled':
      return {
        eyebrow: 'Interface / starting',
        headline: 'This is taking longer\nthan it should.',
        prose: 'The app is still trying to start. You can wait, or retry now.',
        fields: [target],
      }
    case 'server-starting': {
      const copy = STILL_STARTING[failure.readiness.reason ?? ''] ?? {
        headline: 'Podium is still\ncoming up.',
        prose:
          'The server answered, but it has not finished starting and cannot open your board yet. This screen clears itself once it is ready.',
        next: 'podium status',
      }
      return {
        eyebrow: 'Server / starting',
        headline: copy.headline,
        prose: copy.prose,
        fields: [
          target,
          { label: 'Reported state', value: failure.readiness.state },
          { label: 'Next check', value: copy.next, tone: 'command' },
        ],
        reassurance: 'retrying automatically — this screen clears itself',
        selfClearing: true,
      }
    }
    case 'account-missing':
      return {
        eyebrow: 'Account / not found',
        headline: 'This server has no\naccount to open.',
        prose:
          'Podium reached the server and it is not asking for a password, but it has no user account to attach your work to. The likeliest cause is that it is reading a different database than the one you set up.',
        fields: [target, { label: 'Next check', value: 'podium status', tone: 'command' }],
      }
    case 'auth-insecure':
      return {
        eyebrow: 'Connection / not secure',
        headline: 'Connect with HTTPS',
        prose: (failure.guidance ?? httpsRequiredRefusal()).message,
        fields: [
          target,
          { label: 'Required', value: 'https:// or localhost' },
          { label: 'Next check', value: 'podium setup', tone: 'command' },
        ],
      }
    case 'auth-refused':
      return {
        eyebrow: 'Account / refused',
        headline: 'The server would not\nsay who you are.',
        prose:
          'Podium asked the server to identify this browser and the request was refused. The server is reachable, so this is something it decided rather than something the network did.',
        fields: [
          target,
          { label: 'Response', value: `HTTP ${failure.status}`, tone: 'fault' },
          { label: 'Next check', value: 'podium logs --tail', tone: 'command' },
        ],
      }
    case 'auth-intercepted':
      return {
        eyebrow: 'Route / intercepted',
        headline: 'Something else\nanswered for Podium.',
        prose:
          'The address Podium asked for your account returned a web page instead of an answer. A reverse proxy, a service worker, or another server is standing in front of this one.',
        fields: [
          { label: 'Asked', value: `${context.endpoint}/auth/status` },
          { label: 'Expected', value: 'a JSON account answer' },
          { label: 'Received', value: 'a web page', tone: 'fault' },
        ],
      }
    case 'offline-unknown':
      return {
        eyebrow: 'Offline / no local copy',
        headline: 'You are offline, and there\nis no copy to open here.',
        prose:
          'Podium can work from a copy of your board held in this browser, but it has none for this address that the person signed in here may open. Connect to the server once and it keeps one from then on.',
        fields: [target, { label: 'Local copy', value: 'none', tone: 'fault' }],
      }
    case 'offline-ambiguous':
      return {
        eyebrow: 'Offline / ambiguous account',
        headline: 'More than one account\nhas used this browser.',
        prose:
          'Podium keeps each account’s local copy separate, and offline it cannot ask the server which of them is yours. Guessing would show one person’s work to another, so it does not. Connect to the server once and it opens the right one.',
        fields: [
          target,
          { label: 'Local copies', value: `${failure.count} accounts`, tone: 'fault' },
        ],
      }
    case 'replica-blocked':
      return {
        eyebrow: 'Storage / blocked',
        headline: 'This browser will not\nopen Podium’s store.',
        prose:
          'Podium keeps your board in the browser’s own database, and this browser refused to open it. Private browsing, a full disk, or a blocked site-data setting will each do that; a normal window, or clearing space, usually settles it.',
        fields: [target, { label: 'Store', value: 'IndexedDB', tone: 'fault' }],
      }
    case 'replica-busy':
      return {
        eyebrow: 'Storage / in use',
        headline: 'Another Podium page\nis holding the store.',
        prose:
          'Podium keeps your board in the browser’s own database, and a page of Podium you left earlier has not let go of it. Close this tab and any other Podium tab, then open Podium in a new one. Changes that were waiting to be sent are still stored.',
        fields: [target, { label: 'Store', value: 'IndexedDB', tone: 'fault' }],
      }
    default:
      return {
        eyebrow: 'Interface / stopped',
        headline: 'Podium could not\nopen your board.',
        prose:
          'The interface stopped before it could show your work. The detail below is the exact fault, and a reload is worth trying first.',
        fields: [target],
      }
  }
}

/** True when the cause is simply "no session", which is a sign-in and not a fault. */
export function isSignedOut(failure: ReplicaFailure): boolean {
  return failure.kind === 'signed-out'
}

/** The host to print, never the whole URL — the origin is the useful half. */
export function endpointLabel(httpOrigin: string): string {
  try {
    return new URL(httpOrigin, globalThis.location?.href ?? 'http://localhost').host
  } catch {
    return httpOrigin || 'this server'
  }
}

/**
 * Where a page that names no workspace goes on Podium Cloud (POD-9045). Its app serves a
 * workspace under `/w/<slug>`; without one the API refuses with `workspace_required`. That is
 * no fault to diagnose: a tab cached before a move or a typed address belongs in the
 * workspace directory. A page that names a workspace keeps its recovery screen.
 */
export function workspaceDirectoryFor(
  failure: ReplicaFailure,
  pathname: string,
): string | undefined {
  if (failure.kind !== 'auth-refused' || failure.status !== 400) return undefined
  if (failure.code !== 'workspace_required' || workspaceSlug(pathname) !== undefined)
    return undefined
  return '/account/workspaces'
}
