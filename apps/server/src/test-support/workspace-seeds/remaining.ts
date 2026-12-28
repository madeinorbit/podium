/**
 * THE SAME-ID SEED OF RECAP WATERMARKS, QUOTA WINDOWS AND OPERATIONS, shared by its two-workspace
 * test (`store/remaining.workspace.test.ts`) and the completeness test
 * (`store/workspace-isolation.test.ts`, POD-7025). Moved here from that test unchanged: both
 * workspaces hold the same ids and natural keys, with content of their own (see the test's
 * header).
 */

import {
  asCredentialId,
  asMachineId,
  asSessionId,
  asUserId,
  type MachineId,
  type QuotaSample,
  type SessionId,
} from '@podium/model'
import type { PersistedOperation } from '../../modules/operations/store'
import type { ReaderRef } from '../../modules/sessions/read-toolkit'
import type { SessionStore } from '../../store'
import { workspaceRows } from '../store-sql'

export type Tag = 'a' | 'b'
export const WS: Record<Tag, string> = { a: 'ws_a', b: 'ws_b' }
export const TAGS: readonly Tag[] = ['a', 'b']
export const other = (tag: Tag): Tag => (tag === 'a' ? 'b' : 'a')

export const SAMPLING = 15 * 60_000
export const RESETS = Date.parse('2026-11-24T01:00:00.000Z')
export const SEEN = Date.parse('2026-11-17T10:00:00.000Z')
/** When a recap watermark was set and moved: `at` is timestamptz on Postgres. */
export const MARKED_AT = '2026-11-17T09:00:00.000Z'
export const REMARKED_AT = '2026-11-17T09:30:00.000Z'

/** The workspace tables these repositories read and write. */
export const TABLES = [
  'recap_watermarks',
  'quota_windows',
  'machine_quota_readings',
  'operations',
  'notices',
  'concertmaster_entries',
  'machine_setting_state',
  'machine_commands',
  'machine_command_files',
  'machine_command_heads',
  'machine_nudges',
  'machine_links',
  'machine_report_heads',
  'machine_reports_parked',
  'memory_facts',
  'memory_fact_evidence',
  'machine_pairing_codes',
  'chatgpt_sign_in_attempts',
  'credential_sign_in_attempts',
  'machine_moves',
  'agent_branches',
  'sandbox_saves',
] as const

/** One workspace's rows of every table, each in primary-key order, on either engine. */
export async function rowsOf(store: SessionStore, tag: Tag): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const table of TABLES) out[table] = await workspaceRows(store, table, WS[tag])
  return out
}

/** Machine pairing codes both workspaces hold (POD-7998): one live at {@link SEEN}, one expired. */
export const PAIRING_CODE = 'SAME-CODE'
export const EXPIRED_PAIRING_CODE = 'OLD0-CODE'

/**
 * ChatGPT sign-in attempts both workspaces hold (POD-7999), the same ids and states: one waiting
 * and live at {@link SEEN}, one ended and due for deletion.
 */
export const CHATGPT_ATTEMPT = 'chatgpt_same-attempt'
export const CHATGPT_ATTEMPT_STATE = 'same-attempt-state'
export const ENDED_CHATGPT_ATTEMPT = 'chatgpt_ended-attempt'

/**
 * Sign-ins to an agent program on a machine both workspaces hold (POD-8117), the same ids,
 * credentials, home and terminals: one waiting for the person, one waiting for the machine's
 * login report, one ended.
 */
export const SIGN_IN = {
  open: 'signin_same-open',
  reporting: 'signin_same-reporting',
  ended: 'signin_same-ended',
  credential: (n: number) => asCredentialId(`credential-signin-${n}`),
  home: 'home-signin-1',
  terminal: (n: number) => asSessionId(`signin-terminal-${n}`),
} as const

/** A setting's delivery state on a machine (POD-7689), the same key in both workspaces. */
export const SETTING = {
  machineId: asMachineId('machine-settings-seed'),
  scope: 'machine',
  scopeId: 'machine-settings-seed',
  key: 'seed-setting',
} as const

/** The same ids in both workspaces. */
export const READER: ReaderRef = asSessionId('sess-reader')
/** A machine command and its machine (POD-7688). */
export const COMMAND_ID = 'effect:eff-1'
export const COMMAND_MACHINE: MachineId = asMachineId('machine-1')
export const TARGET: SessionId = asSessionId('sess-target')
export const account = (name = 'main'): string => `claude-code::${name}@example.com`

export function sample(tag: Tag, over: Partial<QuotaSample> = {}): QuotaSample {
  return {
    accountKey: account(),
    agent: 'claude-code',
    windowKey: 'weekly-all',
    // The workspace's own content: a read that crossed over would answer the other label.
    label: `Weekly ${tag}`,
    usedPercent: 10,
    resetsAtMs: RESETS,
    windowMinutes: 10080,
    atMs: SEEN,
    source: 'live',
    ...over,
  }
}

/** The same operation id in both workspaces. */
export const opId = (name: string): string => `op_${name}`

/** An operation of `tag`'s workspace: the id and the exclusion group are the same in both, the
 *  step id is the workspace's own. */
export function operation(
  tag: Tag,
  name: string,
  over: Partial<PersistedOperation> = {},
): PersistedOperation {
  return {
    id: opId(name),
    kind: 'test',
    exclusionGroup: 'lifecycle',
    state: 'running',
    createdAt: 1000,
    updatedAt: 1000,
    steps: [{ id: `${tag}-first`, state: 'running' }],
    ...over,
  }
}

/** A user-started update approval, the row `approvedTarget` serves. */
export function approval(
  tag: Tag,
  name: string,
  version: string,
  createdAt: number,
): PersistedOperation {
  return operation(tag, name, {
    kind: 'update',
    exclusionGroup: 'server-update',
    createdBy: 'user',
    createdAt,
    updatedAt: createdAt,
    state: 'done',
    finishedAt: createdAt,
    details: { channel: 'dev', target: { version, critical: false, artifacts: {} } },
  })
}

/** One workspace's rows, written through its own repositories. */
/** The same notice ids and dedupe keys in both workspaces, for the same recipient. */
export const RECIPIENT = asUserId('user:alice')
export const noticeId = (n: number): string => `ntc_${n}`
export const NOTICE_KEY = 'credential-attention:cred_1'

/** The same Concertmaster entry ids in both workspaces, in the same session (POD-7211). */
export const entryId = (n: number): string => `2026-11-17T09:0${n}:00.000Z_e${n}`

/** The same person-memory fact ids in both workspaces, for the same person (POD-7745). */
export const factId = (n: number): string => `m${n}seed`
export const MEMORY_NOW = Date.parse(REMARKED_AT)

/** A fact of the shared memory, written through the repository. */
async function seedFact(
  store: SessionStore,
  tag: Tag,
  n: number,
  tier: 'profile' | 'log',
): Promise<void> {
  const halfLifeMs = tier === 'profile' ? null : 60 * 86_400_000
  const text = `${tag}: fact ${n} about the person`
  await store.personMemory.write(async () => {
    await store.personMemory.insertFact({
      id: factId(n),
      ownerUserId: RECIPIENT,
      scope: 'user',
      botId: '',
      tier,
      text,
      normalized: text
        .toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      saidByPerson: n === 1,
      learnedBySessionId: TARGET,
      learnedByName: 'Concertmaster',
      createdAt: MARKED_AT,
      halfLifeMs,
      reinforcedAtMs: MEMORY_NOW,
      fadesAtMs: halfLifeMs === null ? null : MEMORY_NOW + 3 * halfLifeMs,
      pinned: false,
    })
    await store.personMemory.addEvidence({
      id: `ev-${n}`,
      factId: factId(n),
      kind: 'write',
      at: MARKED_AT,
      atMs: MEMORY_NOW,
      sessionId: TARGET,
      messageId: null,
      saidByPerson: n === 1,
    })
  })
}

export async function seed(store: SessionStore, tag: Tag): Promise<void> {
  // A profile fact and a log fact of one person, the same ids in both workspaces.
  await seedFact(store, tag, 1, 'profile')
  await seedFact(store, tag, 2, 'log')
  // A message and an open ask of one conversation, the same ids in both workspaces.
  await store.concertmaster.addSay({
    id: entryId(1),
    sessionId: TARGET,
    body: `${tag}: started`,
    createdAt: MARKED_AT,
  })
  await store.concertmaster.addAsk({
    id: entryId(2),
    sessionId: TARGET,
    askKind: 'question',
    title: `${tag}: which one?`,
    createdAt: REMARKED_AT,
  })
  // An open notice and a read mention, the same ids in both workspaces (POD-6881).
  await store.notices.open({
    id: noticeId(1),
    recipientUserId: RECIPIENT,
    kind: 'credential-attention',
    subjectKind: 'credential',
    subjectId: 'cred_1',
    title: `${tag}: a credential needs attention`,
    dedupeKey: NOTICE_KEY,
    createdAt: MARKED_AT,
  })
  await store.notices.open({
    id: noticeId(2),
    recipientUserId: RECIPIENT,
    kind: 'mention',
    subjectKind: 'issue',
    subjectId: 'iss-1',
    title: `${tag}: you were mentioned`,
    dedupeKey: 'mention:iss-1:c1',
    createdAt: REMARKED_AT,
  })
  await store.readWatermarks.setRecapWatermark(READER, TARGET, `${tag}-mark-1`, MARKED_AT)
  await store.machineSettingState.recordSent(SETTING, tag === 'a' ? 3 : 7)
  // One waiting machine command and its machine's numbers (POD-7688).
  const seq = await store.machineCommands.nextSeq(COMMAND_MACHINE, SEEN)
  await store.machineCommands.insert({
    id: COMMAND_ID,
    machineId: COMMAND_MACHINE,
    seq,
    kind: 'test.probe',
    partition: 'session:sess-target',
    bodyJson: JSON.stringify({ tag }),
    onBehalfOf: null,
    startBy: null,
    runIfJson: null,
    now: SEEN,
  })
  // Its file (POD-8060): the same command and name, each workspace's own object.
  await store.machineCommandFiles.insert(
    COMMAND_ID,
    [
      {
        name: 'text',
        size: 3,
        sha256: tag.repeat(64),
        storageKey: `machine-command-files/${tag}-object`,
      },
    ],
    SEEN,
  )
  await store.machineNudges.raise(COMMAND_MACHINE, 'machine-commands', SEEN)
  // The process that holds the machine's link (POD-8030).
  await store.machineLinks.hold(COMMAND_MACHINE, `${tag}-holder`, `unix:/run/${tag}.sock`, SEEN)
  // The same machine's report history and one parked report (POD-7725).
  await store.machineReports.heads(COMMAND_MACHINE, SEEN)
  await store.machineReports.writeHeads(
    {
      machineId: COMMAND_MACHINE,
      databaseId: `${tag}-daemon-db`,
      epoch: 1,
      savedThrough: tag === 'a' ? 4 : 9,
    },
    SEEN,
  )
  await store.machineReports.park(
    {
      machineId: COMMAND_MACHINE,
      epoch: 1,
      seq: 3,
      kind: 'test.report',
      body: JSON.stringify({ tag }),
      error: `${tag}: apply failed`,
    },
    SEEN,
  )

  // A live machine pairing code and an expired one, the same codes with workspace-keyed hashes,
  // each with a grant of its own (POD-7998).
  await store.machinePairingCodes.issue(
    PAIRING_CODE,
    JSON.stringify({ ownerUserId: `${tag}-owner` }),
    SEEN,
    SEEN + 10 * 60_000,
  )
  await store.machinePairingCodes.issue(
    EXPIRED_PAIRING_CODE,
    JSON.stringify({ ownerUserId: `${tag}-owner` }),
    SEEN - 20 * 60_000,
    SEEN - 10 * 60_000,
  )

  // A live ChatGPT sign-in attempt and an ended one, the same ids and states in both workspaces,
  // each owned by a member of its own (POD-7999). The sealed value is a stand-in.
  for (const [id, state, createdAt] of [
    [CHATGPT_ATTEMPT, CHATGPT_ATTEMPT_STATE, SEEN],
    [ENDED_CHATGPT_ATTEMPT, `${CHATGPT_ATTEMPT_STATE}-ended`, SEEN - 30 * 60_000],
  ] as const) {
    await store.chatgptSignInAttempts.insert({
      id,
      ownerUserId: asUserId(`${tag}-owner`),
      label: `${tag} attempt`,
      state,
      redirectUri: 'http://127.0.0.1:1455/auth/callback',
      returningJson: undefined,
      sealed: {
        ciphertext: Buffer.from(`${tag}-sealed`),
        nonce: Buffer.from(`${tag}-nonce`),
        keyId: `${tag}-key`,
      },
      createdAt,
      expiresAt: createdAt + 10 * 60_000,
      deleteAt: createdAt + 20 * 60_000,
    })
  }

  // Sign-ins to an agent program (POD-8117), each owned by a member of its own workspace.
  for (const [n, id] of [SIGN_IN.open, SIGN_IN.reporting, SIGN_IN.ended].entries()) {
    await store.credentialSignInAttempts.insertOrOpen({
      id,
      credentialId: SIGN_IN.credential(n + 1),
      renews: false,
      userId: asUserId(`${tag}-owner`),
      machineId: COMMAND_MACHINE,
      credentialType: 'anthropic.claude-login',
      harness: 'claude-code',
      label: `${tag} sign-in ${n + 1}`,
      expiresAt: SEEN + 30 * 60_000,
      now: SEEN,
    })
  }
  for (const [n, id] of [SIGN_IN.open, SIGN_IN.reporting].entries()) {
    await store.credentialSignInAttempts.homeReady(id, SIGN_IN.home, n === 0, SEEN)
    await store.credentialSignInAttempts.sessionStarted(id, SIGN_IN.terminal(n + 1), SEEN)
  }
  await store.credentialSignInAttempts.exitRecorded(SIGN_IN.reporting, 0, SEEN)
  await store.credentialSignInAttempts.awaitReport(
    SIGN_IN.reporting,
    `${tag}: no login report`,
    SEEN + 60_000,
    SEEN,
  )
  await store.credentialSignInAttempts.end(
    SIGN_IN.ended,
    { state: 'failed', reason: `${tag}: failed`, outcomeJson: null },
    SEEN,
  )

  await store.quotaHistory.saveReading(
    COMMAND_MACHINE,
    { agents: [], sampledAt: MARKED_AT },
    MARKED_AT,
  )

  // Two series: `main` with one window, `spare` with an older and a newer window.
  await store.quotaHistory.record(sample(tag), SAMPLING, null)
  await store.quotaHistory.record(
    sample(tag, { accountKey: account('spare'), resetsAtMs: RESETS - 7 * 86_400_000 }),
    SAMPLING,
    null,
  )
  await store.quotaHistory.record(sample(tag, { accountKey: account('spare') }), SAMPLING)

  // A live operation holding `lifecycle`, a finished one, a finished one whose cleanup is
  // pending, and two settled approvals.
  await store.operations.insert(operation(tag, 'live'))
  await store.operations.insert(
    operation(tag, 'finished', {
      exclusionGroup: 'reindex',
      state: 'done',
      createdAt: 900,
      updatedAt: 900,
      finishedAt: 900,
    }),
  )
  await store.operations.insert(
    operation(tag, 'cleanup', {
      exclusionGroup: 'reindex',
      state: 'failed',
      createdAt: 800,
      updatedAt: 800,
      finishedAt: 800,
      details: { cleanup: { status: 'pending' } },
    }),
  )
  await store.operations.insert(approval(tag, 'approved-old', `${tag}-1`, 500))
  await store.operations.insert(approval(tag, 'approved-new', `${tag}-2`, 600))
}
