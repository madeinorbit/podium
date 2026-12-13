/** A park is shown only when its machine could not confirm the process ended (POD-8018). */
import { defineCommandStatus } from './define'

export const sessionParkStatus = defineCommandStatus({
  kind: 'session.park',
  title: "End the session's process",
  running: "Ending the session's process",
  cancel: 'never',
  failed: (reason) =>
    `{machine} could not end the session's process: ${reason.replace(/[.!?]+$/u, '')}. It may still be running there. Resume the session and end it again, or end the process on the machine.`,
  unknown: "{machine} lost track of ending the session's process. It may still be running there.",
  reasons: { failed: 'no reason was given' },
})
