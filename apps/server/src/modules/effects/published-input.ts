/**
 * WHAT THE FEED CARRIES OF AN EFFECT'S INPUT (ADR 12 D5, POD-6770).
 *
 * Five kinds publish less than they store: an answer shows how it was given
 * and never the answer, a file save its size and never its bytes. Each rule is
 * serializable data applied to the STORED input (the create parses the input
 * before it stores it), kept here with no imports from the kinds' own modules, so every
 * process that builds an effect record from the database applies the same
 * rule: the server, and the sync worker, which holds no executor.
 *
 * A kind with no rule publishes its stored input whole. A kind the server does
 * not serve publishes none (`effectPublication`).
 */

import { commandStatusOf } from '@podium/protocol/command-status'

type Stored = Record<string, unknown>

type Field =
  | string
  | { readonly lengthOf: string }
  | { readonly from: string; readonly when: 'defined' | 'present' | 'truthy' }
  /** The value, and when it holds an `originUrl`, that address without its user part. */
  | { readonly addressOf: string }
type PublicationRule =
  | { readonly omit: readonly string[] }
  | { readonly fields: Readonly<Record<string, Field>> }

const defined = (key: string): Field => ({ from: key, when: 'defined' })

/**
 * SYSTEM-STARTED KINDS THAT STAY OFF THE FEED (POD-6941).
 *
 * The connect-scan job starts a `machine.scan` record with no creator
 * for every machine about once a minute, and each scan moves its record four
 * times (pending, running, its stage, the result with every repository found):
 * most of the change log, for records no device receives. Feed visibility
 * admits an effect's creator, its deciders and the readers of an issue or
 * session target; a creatorless record on a machine has none of them. So such
 * a record is neither captured (`record-sources.ts`) nor built. The effects
 * table still holds it: it is a machine's last scan, and the scan a person's
 * ask joins while it runs. What the scan found reaches devices through the
 * records that own it (repositories, checkouts).
 *
 * The rule is `effectOnFeed` (`feed.ts`) and, in SQL, the `effect`
 * declaration's row filter; the kind token fingerprints this list, since it
 * decides which records exist.
 */
export const SYSTEM_EFFECT_KINDS_OFF_FEED: readonly string[] = ['machine.scan']

/** The rules, by effect kind. The kind token fingerprints these data, rather
 * than function source, so bundled server and worker builds get the same token. */
export const EFFECT_PUBLISHED_INPUT = {
  // The feed shows how it was answered, never the answer.
  'session.answer': { fields: { via: 'via', interactionId: defined('interactionId') } },
  // The task's long texts are on the task, not on its start.
  'issue.start': { omit: ['description', 'brief'] },
  // A save (a machine command since POD-8060) shows where and how much, never the bytes: the
  // body holds none, and its folders stay on the server.
  'folder.create': { omit: ['machineId'] },
  'folder.rename': { omit: ['machineId'] },
  'repo.create': { omit: ['machineId'] },
  'file.write': {
    fields: {
      path: 'path',
      size: 'size',
      baseHash: { from: 'baseHash', when: 'truthy' },
    },
  },
  'upload.place': { fields: { filename: 'filename', mimeType: 'mimeType', size: 'size' } },
  // A model change (a machine command since POD-8065) shows the model and effort chosen; the
  // session is its target, and its latest start stays on the server.
  'session.configure': { fields: { model: defined('model'), effort: defined('effort') } },
  'session.compact': { omit: ['sessionId', 'notAfter'] },
  'session.handoff': { fields: { machineId: 'machineId' } },
  // A stop's record (POD-8016): the turn it names; the session is its target.
  'session.interrupt': { fields: { turn: defined('turn') } },
  // A workspace fetch (POD-8073) shows whose work folder is looked at; the paths and machines its
  // legs are built from stay on the server.
  'workspace.peek': { fields: { sourceSessionId: 'sourceSessionId' } },
  'peek.clean': { omit: ['callerSessionId'] },
  // A clone (a machine command since POD-8082) shows the repository and the folder, never a user
  // part of an address (`git@`); an address with a secret is never stored.
  'repo.clone': {
    fields: {
      repository: { addressOf: 'repository' },
      destination: 'destination',
      prefix: defined('prefix'),
    },
  },
  // A worktree removal (POD-8015) shows what is removed, not the sessions the machine checks.
  'worktree.free': {
    fields: {
      issueId: 'issueId',
      forced: defined('forced'),
    },
  },
  'issue.cleanup': { fields: { issueId: 'issueId' } },
  // An issue's git actions (POD-8067) show the issue; the kind is the action.
  'issue.rebase': { fields: { issueId: 'issueId' } },
  'issue.pr': { fields: { issueId: 'issueId' } },
  'issue.merge': { fields: { issueId: 'issueId' } },
  // A worktree's making (POD-8068) shows the folder and the branch, not the start's saved columns.
  'worktree.ensure': {
    fields: {
      plan: 'plan',
    },
  },
  'session.launch': {
    fields: {
      agentKind: defined('agentKind'),
      cwd: 'cwd',
      // Where its draft task goes (POD-6408): a device that reloads while the
      // launch waits paints the task's placeholder from this. Not a secret.
      machineId: defined('machineId'),
      issueId: defined('issueId'),
      title: defined('title'),
      model: defined('model'),
      effort: defined('effort'),
      wake: defined('wake'),
      draftIssue: defined('draftIssue'),
      // The credential chosen, or null for its harness's own login (POD-7069):
      // a start refused for its credential gets no session row, so a device
      // names the credential from this record alone. An id, never a secret,
      // and the session row carries it too once one is born.
      credentialId: defined('credentialId'),
    },
  },
} as const satisfies Record<string, PublicationRule>

/** An address without its user part: `https://user@host/x` and `git@host:x` lose `user@`. */
function withoutAddressUser(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  const url = (value as { originUrl?: unknown }).originUrl
  if (typeof url !== 'string') return value
  const full = url.trim().match(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#]*@(.*)$/u)
  const scp = full ? null : url.trim().match(/^[^@/:]+@([^:/]+:.*)$/u)
  const bare = full ? `${full[1]}${full[2]}` : scp ? (scp[1] ?? url) : url
  return { ...value, originUrl: bare }
}

function publish(rule: PublicationRule, input: Stored): Stored {
  if ('omit' in rule) {
    const out = { ...input }
    for (const key of rule.omit) delete out[key]
    return out
  }
  const out: Stored = {}
  for (const [key, field] of Object.entries(rule.fields)) {
    if (typeof field === 'string') out[key] = input[field]
    else if ('lengthOf' in field) out[key] = (input[field.lengthOf] as { length: number }).length
    else if ('addressOf' in field) out[key] = withoutAddressUser(input[field.addressOf])
    else {
      const value = input[field.from]
      const include =
        field.when === 'present'
          ? field.from in input
          : field.when === 'defined'
            ? value !== undefined
            : !!value
      if (include) out[key] = value
    }
  }
  return out
}

export type PublishingEffectKind = keyof typeof EFFECT_PUBLISHED_INPUT

/**
 * A machine command's record (POD-8015): its stored input is the command's body, published by
 * the kind's rule above or whole. A kind with no declaration in `@podium/protocol/command-status`
 * publishes none, as a kind the server does not serve.
 */
export function commandRecordInput(kind: string, input: unknown): unknown {
  if (commandStatusOf(kind) === undefined) return null
  const rule = (EFFECT_PUBLISHED_INPUT as Readonly<Record<string, PublicationRule | undefined>>)[
    kind
  ]
  if (rule === undefined) return input ?? null
  if (input === null || typeof input !== 'object') return null
  try {
    return publish(rule, input as Stored)
  } catch {
    return null
  }
}

/**
 * THE KINDS A SERVER SERVES (POD-7766), as data: every kind of the static table (`EFFECT_KINDS`,
 * `kind-table.ts`), whose executors the machine process registers. A process that builds no
 * relay and serves `kindTokens` (the Sync process) reads its effect digest from this list;
 * `published-input.test.ts` holds it equal to the table and `server-effects.test.ts` to a composed
 * machine process's registry, so a new kind that is not added here fails those tests instead of
 * moving every client app's token apart.
 */
export const SERVED_EFFECT_KINDS: readonly string[] = [
  'approval',
  'folder.scan',
  'issue.addSession',
  'issue.artifactAdd',
  'issue.artifactPublish',
  'issue.artifactRemove',
  'issue.assistant',
  'issue.begin',
  'issue.start',
  'issue.stop',
  'machine.scan',
  'machine.update',
  'server.move',
  'server.update',
  'session.answer',
  'session.handoff',
  'session.launch',
]

/** How each served kind publishes its stored input: by its rule above, or whole (no `publish`). */
export interface EffectPublication {
  get(kind: string): { readonly kind: string; publish?(input: Stored): unknown } | undefined
}

/**
 * The publication of the kinds `served`, each by its rule above or whole: the same data in every
 * process (POD-8161: no process reads a kind's publication from an executor).
 */
export function effectPublication(served: Iterable<string>): EffectPublication {
  const kinds = new Set(served)
  const rules: Readonly<Record<string, PublicationRule | undefined>> = EFFECT_PUBLISHED_INPUT
  return {
    get: (kind) => {
      if (!kinds.has(kind)) return undefined
      const rule = rules[kind]
      return rule === undefined ? { kind } : { kind, publish: (input) => publish(rule, input) }
    },
  }
}
