/** Read the pinned server's wire minimums without installing dependencies or booting it. */
import {
  MIN_ADMITTED_DAEMON_WIRE_VERSION,
  MIN_CLIENT_WIRE_VERSION,
} from '../packages/protocol/src/version'

export const hostedVersions = {
  minDaemonWire: MIN_ADMITTED_DAEMON_WIRE_VERSION,
  minClientWire: MIN_CLIENT_WIRE_VERSION,
}

if (import.meta.main) console.log(JSON.stringify(hostedVersions))
