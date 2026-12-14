/** Independent writer for the hosted-grant database race; no shared process state. */
import { asMachineId } from '@podium/model'
import type { UpdateGrantMessage } from '@podium/protocol'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { SessionStore } from '../store'

const input = JSON.parse(process.env.PODIUM_HOSTED_GRANT_TEST_INPUT ?? '') as {
  location: string
  source: string
  machine: string
  grant: UpdateGrantMessage
}
const store = await SessionStore.open(input.location, null, {
  workspace: SELF_HOSTED_WORKSPACE_ID,
  changeCapture: 'whenLogAttaches',
  poolSize: 1,
})
try {
  const go = new Promise<void>((resolve) => process.stdin.once('data', () => resolve()))
  process.stdout.write('ready\n')
  await go
  const claim = await store.updateRecovery.hostedGrant(
    asMachineId(input.machine),
    input.source,
    input.grant,
  )
  process.stdout.write(`claim:${JSON.stringify(claim)}\n`)
} finally {
  await store.close()
}
