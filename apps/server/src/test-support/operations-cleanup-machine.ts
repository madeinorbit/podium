/** Fault injection after a real update cancel, inside the production machine child. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from '@podium/runtime/local-machine'
import { runMachineChildIfRequested } from '../machine-child'
import { OperationEngine, systemOperationClock } from '../modules/operations/engine'
import { OperationKindRegistry } from '../modules/operations/kinds'
import { updateOperationKind } from '../modules/updates/operation'
import { SessionStore, storeLocation } from '../store'

await runMachineChildIfRequested()
const store = await SessionStore.open(storeLocation(), undefined, {
  secondWriter: true,
  changeCapture: 'whenLogAttaches',
})
const registry = new OperationKindRegistry()
const update = updateOperationKind()
const onCancel = update.onCancel
if (!onCancel) throw new Error('update cancel hook missing')
const kind: ReturnType<typeof updateOperationKind> = {
  ...update,
  plan: () => ({ steps: [{ id: 'prepare' }, { id: 'machines' }] }),
  runners: { prepare: { reversible: true, ensure: async () => ({ state: 'running' }) } },
  onCancel: async (input) => {
    await onCancel(input)
    throw new Error('injected loss of the cancel result before it was saved')
  },
}
registry.register(kind)
const engine = new OperationEngine({
  store: store.operations,
  registry,
  clock: systemOperationClock,
})
try {
  // The restarted child finds the terminal row, never replays its live hook, and runs no worker.
  if (!(await store.operations.get('op_cleanup_restart'))) {
    await engine.start('update', undefined, { id: 'op_cleanup_restart' })
    await engine.whenSettled('op_cleanup_restart')
    await engine.cancel('op_cleanup_restart')
  }
} finally {
  engine.stop()
  await store.close()
}
writeFileSync(join(stateDir(), `operations-cleanup-machine-${process.pid}.ready`), 'ready')
