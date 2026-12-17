/**
 * POD-9037: the CLI on a machine paired to this server carries the person's sign-in.
 * Disabling or removing that member ends it at the very next call, through the real
 * identity guard, and the CLI says so in words.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveRemoteSignIn } from '@podium/runtime/session-token'
import { afterEach, expect, it } from 'vitest'
import { makeOperatorIssueClient, notSignedInMessage } from '../../cli/src/operator-client'
import {
  MEMBERS,
  startTwoMemberInstance,
  type TwoMemberInstance,
} from './test-support/two-member-instance'

const instances: TwoMemberInstance[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type StatsClient = { issues: { stats: { query(input: unknown): Promise<unknown> } } }

/** Bob's CLI on another machine: a device sign-in stored for this server's origin. */
async function bobsCli(inst: TwoMemberInstance): Promise<StatsClient> {
  const cookie = await inst.signInDevice('bob')
  const token = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1))
  const at = mkdtempSync(join(tmpdir(), 'podium-cli-paired-'))
  dirs.push(at)
  saveRemoteSignIn(inst.origin, { token, expiresAt: '2999-01-01T00:00:00.000Z' }, at)
  return makeOperatorIssueClient(
    { kind: 'paired', origin: inst.origin },
    { at, env: {}, config: {} },
  ) as never as StatsClient
}

for (const action of ['disable', 'remove'] as const) {
  it(`a ${action}d member's CLI sign-in stops working at the next call`, async () => {
    const inst = await startTwoMemberInstance()
    instances.push(inst)
    const cli = await bobsCli(inst)
    await expect(cli.issues.stats.query({})).resolves.toBeDefined()

    const alice = await inst.as('alice')
    const answer = await fetch(new URL(`/auth/members/${action}`, inst.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ id: MEMBERS.bob.id, current: MEMBERS.alice.password }),
    })
    expect(answer.status, await answer.clone().text()).toBe(200)

    await expect(cli.issues.stats.query({})).rejects.toThrow(
      notSignedInMessage(inst.origin, 'rejected'),
    )
  })
}
