/**
 * THE PARK COMMANDS A TEST'S SESSION HAS (POD-7756). A park the server wants is one stored
 * `session.park` machine command; a fake daemon that does not take machine commands leaves it
 * waiting, so a test reads the session's commands that have not ended.
 */
import type { MachineId, SessionId } from '@podium/model'
import type { SessionStore } from '../store'

/** The ids of the session's `session.park` commands that have not ended, on `machineId`. */
export async function openParkCommands(
  store: SessionStore,
  sessionId: SessionId,
  machineId: MachineId = store.hostMachine!.id,
): Promise<string[]> {
  const partition = `session:${sessionId}`
  return (await store.machineCommands.openOfKind(machineId, 'session.park'))
    .filter((command) => command.partition === partition)
    .map((command) => command.id)
}
