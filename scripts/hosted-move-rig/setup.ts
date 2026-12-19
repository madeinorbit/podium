/**
 * THE RIG WORKSPACE'S LIVE PART, made through the self-hosted server's own routes as its people
 * would make it (the history underneath is `seed.ts`):
 *
 *   - two more members, invited by the first administrator and accepting as themselves;
 *   - three sessions of the scripted agent running on the two daemons (two on `laptop`, one on
 *     `buildbox`), each given a run of prompts so its transcript and terminal have a history;
 *   - each member's own issues, comments and mail;
 *   - an hourly automation aimed at a running session and a one-off one a day ahead;
 *   - mail queued to a session whose machine is never online again (it waits for it);
 *   - files of the classes a member can make: committed artifacts (text and binary), an artifact
 *     upload left half-sent, and an image held for a session not started yet. The transcripts
 *     of the running sessions are mirrored by the server as they grow.
 *
 * Two phases, because the history is written between them while the server is stopped:
 *   setup.ts members    the members (the history's issues and sessions are spread over them)
 *   setup.ts live       everything else, after `seed.ts`
 * Writes the manifest the after-move checks read to RIG_MANIFEST (default /state/rig-manifest.json).
 * Runs inside the `source` container (`rig.sh setup`).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { chatBodyReadPath } from '@podium/protocol'
import { login, longOutputOf, trpc } from './admin'

const MEMBERS = [
  { email: 'ana@example.com', name: 'Ana Member' },
  { email: 'ben@example.com', name: 'Ben Member' },
]
const TURNS = Number(process.env.RIG_SETUP_TURNS ?? 12)
const manifestPath = process.env.RIG_MANIFEST ?? '/state/rig-manifest.json'
const server = process.env.RIG_SERVER ?? 'http://127.0.0.1:18787'
const started = Date.now()
const note = (step: string, data: Record<string, unknown> = {}) =>
  console.log(
    JSON.stringify({ setup: step, s: Math.round((Date.now() - started) / 1000), ...data }),
  )

// biome-ignore lint/suspicious/noExplicitAny: the rig calls the routes loosely and checks answers itself
type Loose = any
const post = async (path: string, cookie: string, body: unknown): Promise<Loose> => {
  const response = await fetch(`${server}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${path} ${response.status}: ${text.slice(0, 400)}`)
  return JSON.parse(text)
}
const until = async <T>(
  what: string,
  ms: number,
  probe: () => Promise<T | undefined>,
): Promise<T> => {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await probe().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(1000)
  }
}

const phase = process.argv[2]
if (phase !== 'members' && phase !== 'live') throw new Error('usage: setup.ts members|live')
const ownerCookie = await login()
const owner: Loose = trpc(ownerCookie)
const password = process.env.RIG_MEMBER_PASSWORD ?? process.env.RIG_PASSWORD!
const membersPath = '/state/rig-members.json'

// ---- members --------------------------------------------------------------------------------
if (phase === 'members') {
  const made: { email: string; name: string; id: string }[] = []
  for (const member of MEMBERS) {
    const answer = await post('/auth/members/invite', ownerCookie, {
      email: member.email,
      role: 'member',
    })
    await post('/auth/members/complete', '', {
      token: answer.invite.token,
      email: member.email,
      password,
      displayName: member.name,
    })
    made.push({ ...member, id: answer.invite.memberId })
  }
  writeFileSync(membersPath, JSON.stringify(made))
  note('members', { members: made.map((m) => m.email) })
  process.exit(0)
}
const members: { email: string; name: string; id: string }[] = JSON.parse(
  readFileSync(membersPath, 'utf8'),
)
const seedNote = existsSync('/state/rig-seed.json')
  ? JSON.parse(readFileSync('/state/rig-seed.json', 'utf8'))
  : {}

// ---- machines and the three running sessions -----------------------------------------------
const machines: Loose[] = await owner.machines.list.query()
const machineId = (name: string) => {
  const found = machines.find((m) => m.name === name)
  if (!found) throw new Error(`no machine ${name}: ${machines.map((m) => m.name).join(', ')}`)
  return found.id as string
}
const placement = [
  { title: 'rig agent one', machine: 'laptop' },
  { title: 'rig agent two', machine: 'laptop' },
  { title: 'rig agent three', machine: 'buildbox' },
]
const sessions: { id: string; machine: string; machineId: string; title: string }[] = []
for (const place of placement) {
  const created = await owner.sessions.create.mutate({
    agentKind: 'claude-code',
    cwd: '/work',
    title: place.title,
    machineId: machineId(place.machine),
  })
  if (!created.sessionId) throw new Error(`sessions.create answered ${JSON.stringify(created)}`)
  sessions.push({
    id: created.sessionId,
    machine: place.machine,
    machineId: machineId(place.machine),
    title: place.title,
  })
}
for (const session of sessions) {
  await until(`${session.title} live`, 90_000, async () => {
    const status = await owner.sessions.status.query({ ref: session.id })
    return status?.status === 'live' ? true : undefined
  })
}
note('sessions live', { sessions: sessions.map((s) => `${s.title}@${s.machine}`) })
for (let turn = 1; turn <= TURNS; turn++) {
  for (const session of sessions) {
    await owner.sessions.sendText.mutate({
      sessionId: session.id,
      text: `before the move: turn ${turn} of ${session.title}`,
    })
  }
  await Bun.sleep(400)
}
note('prompts sent', { turns: TURNS })

// A machine upload before the move (POD-9060): a long tool output goes up as a chat body with
// the machine upload token, so the workspace's upload key exists, is moved, and must open on
// Podium Cloud for the check's upload after the move.
{
  const marker = `rig-long-output ${sessions[0]!.id}`
  await owner.sessions.sendText.mutate({ sessionId: sessions[0]!.id, text: marker })
  const sha256 = createHash('sha256').update(longOutputOf(marker)).digest('hex')
  const server = process.env.RIG_SERVER ?? 'http://127.0.0.1:18787'
  const bytes = await until('the long output to be stored', 120_000, async () => {
    const response = await fetch(`${server}${chatBodyReadPath(sessions[0]!.id, sha256)}`, {
      headers: { cookie: ownerCookie },
    })
    return response.ok ? (await response.arrayBuffer()).byteLength : undefined
  })
  note('machine upload', { bytes, sha256 })
}

// A stored credential (a Claude token: its shape is checked, no provider is called), so the
// check can prove after the move that a sealed secret of the workspace still opens: a new
// session given it receives the same token. Only its digest is written down.
const claudeToken = `sk-ant-oat01-rig-${randomBytes(24).toString('hex')}`
const credential = {
  id: (
    await owner.credentials.add.mutate({
      type: 'anthropic.claude-token',
      label: 'rig Claude token',
      secret: claudeToken,
    })
  ).credentialId as string,
  sha256: createHash('sha256').update(claudeToken).digest('hex'),
}
note('credential stored', { id: credential.id })

// The members may use `buildbox` (shared by its owner, as a person does on the machine screen).
for (const member of members) {
  await owner.machines.share.mutate({
    id: machineId('buildbox'),
    grantee: member.id,
    verb: 'use',
    acknowledgeSharedMachine: true,
  })
}

// ---- each member's own work -----------------------------------------------------------------
const issues: { id: string; owner: string; title: string }[] = []
const people = [{ email: undefined as string | undefined, name: 'owner' }, ...members]
for (const person of people) {
  const cookie = person.email ? await login(person.email, password) : ownerCookie
  const client: Loose = trpc(cookie)
  for (let index = 1; index <= 3; index++) {
    const title = `${person.name}: rig issue ${index}`
    const issue = await client.issues.create.mutate({
      repoPath: '/work',
      title,
      description: `Made by ${person.name} before the move. Searchable word: zanzibar${index}.`,
      startNow: false,
      machineId: machineId('buildbox'),
    })
    if (!issue.id) throw new Error(`issues.create answered ${JSON.stringify(issue)}`)
    issues.push({ id: issue.id, owner: person.name, title })
  }
}
note('issues', { issues: issues.length })

// ---- automations ----------------------------------------------------------------------------
const automations = [
  await owner.automations.create.mutate({
    name: 'rig hourly nudge',
    scheduleKind: 'cron',
    cron: '0 * * * *',
    targetSessionId: sessions[0]!.id,
    agentKind: 'claude-code',
    prompt: 'hourly nudge from the rig automation',
    enabled: true,
  }),
  await owner.automations.create.mutate({
    name: 'rig one-off tomorrow',
    scheduleKind: 'once',
    runAt: new Date(Date.now() + 86_400_000).toISOString(),
    repoPath: '/work',
    agentKind: 'claude-code',
    prompt: 'one-off from the rig automation',
    enabled: true,
  }),
]
note('automations', { automations: automations.map((a: Loose) => a?.id ?? a) })

// ---- mail -----------------------------------------------------------------------------------
const sent: Loose[] = []
for (const session of sessions) {
  sent.push(
    await owner.messages.send.mutate({
      to: session.id,
      body: `mail before the move to ${session.title}`,
      urgency: 'next-turn',
    }),
  )
}
// Queued: an ended session of the history, on a machine that is never online again.
const queuedTo: string | undefined = process.env.RIG_QUEUED_TO ?? seedNote.endedSessionId
if (queuedTo) {
  sent.push(
    await owner.messages.send.mutate({
      to: queuedTo,
      body: 'queued mail: waits for a machine that is not online',
      lifecycle: 'wait',
      urgency: 'next-turn',
    }),
  )
}
note('mail', { sent: sent.length, queuedTo: queuedTo ?? null })

// ---- files ----------------------------------------------------------------------------------
const panel = async (issueId: string, upload: Loose) =>
  owner.issues.panelApply.mutate({ id: issueId, op: 'artifact-upload', upload })
const artifacts: { issueId: string; path: string; bytes: number }[] = []
const putArtifact = async (issueId: string, path: string, bytes: Uint8Array, commit = true) => {
  const uploadId = randomUUID()
  await panel(issueId, {
    action: 'begin',
    uploadId,
    path,
    entry: path,
    files: [{ path, size: bytes.length }],
    title: path,
  })
  const CHUNK = 192 * 1024
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    await panel(issueId, {
      action: 'chunk',
      uploadId,
      file: path,
      offset,
      dataBase64: Buffer.from(bytes.subarray(offset, offset + CHUNK)).toString('base64'),
    })
    if (!commit) return uploadId
  }
  if (commit) await panel(issueId, { action: 'commit', uploadId })
  artifacts.push({ issueId, path, bytes: bytes.length })
  return uploadId
}
const ownerIssues = issues.filter((issue) => issue.owner === 'owner')
await putArtifact(
  ownerIssues[0]!.id,
  'report.md',
  Buffer.from(`# Rig report\n\n${'line of the report\n'.repeat(400)}`),
)
await putArtifact(ownerIssues[1]!.id, 'shot.bin', randomBytes(2 * 1024 * 1024))
await putArtifact(
  ownerIssues[2]!.id,
  'notes.html',
  Buffer.from(`<!doctype html><title>rig</title><p>${'x'.repeat(20_000)}</p>`),
)
const halfSent = await putArtifact(
  ownerIssues[2]!.id,
  'half-sent.bin',
  randomBytes(600 * 1024),
  false,
)
const pending = await owner.sessions.uploadImage.mutate({
  sessionId: randomUUID(),
  filename: 'pending.png',
  mimeType: 'image/png',
  dataBase64: randomBytes(300 * 1024).toString('base64'),
  machineId: sessions[0]!.machineId,
  pending: true,
})
note('files', { artifacts: artifacts.length, halfSent, pending })

writeFileSync(
  manifestPath,
  JSON.stringify(
    {
      at: new Date().toISOString(),
      owner: 'first administrator',
      members,
      sessions,
      issues,
      automations,
      artifacts,
      credential,
      halfSentUpload: halfSent,
      pendingUpload: pending,
      queuedMailTo: queuedTo ?? null,
      turnsBefore: TURNS,
    },
    null,
    2,
  ),
)
note('done', { manifest: manifestPath })
