import { supported, unsupported } from '../../../manifest.js'
import { contextCapabilityFor } from '../../../registry.js'
import type { DriverCapabilities } from '../../capabilities.js'

/** Capabilities of the Claude stream engine: one `claude` stream-json child
 *  under podium-host, server family (ADR 11, POD-4612). */
export function claudeSdkCapabilities(): DriverCapabilities {
  return {
    context: contextCapabilityFor('claude-code', 'claude-sdk'),
    send: {
      readiness: { kind: 'driver-managed' },
      // `steer` (POD-7707): a line written into a running turn is queued by
      // the CLI and read after the running tool call, inside the same turn —
      // measured on claude 2.1.334. See `ClaudeStreamTurn.steer`.
      native: ['at-boundary', 'when-ready', 'queue', 'steer'],
      // The CLI's own ack of the user line's uuid (`command_lifecycle`, or the
      // `--replay-user-messages` echo), never the write (POD-4836).
      proof: ['protocol-ack'],
      mayReturnUnverified: false,
    },
    interrupt: { fenceOnProviderConfirmation: true },
    interactions: supported({
      kinds: ['permission'],
      source: 'sdk-callback',
      answerable: 'structured',
      atLeastOnce: false,
    }),
    observation: { watchLevels: ['coarse', 'fine'], cursorMaterial: 'sdk-event-seq' },
    transcript: supported({ history: true }),
    /**
     * AN IMAGE AS PIXELS, A FILE AS ITS PATH (POD-6093). The stream-json user
     * line takes the Messages API's base64 image block, which the CLI hands
     * the model as an image (measured on 2.1.299). Nothing typed carries a
     * zip or a CSV, so a file rides as path-text, as the terminal driver
     * types it.
     */
    staging: supported({
      kinds: ['image', 'file'],
      promptForm: { image: 'local-image', file: 'path-text' },
    }),
    attach: unsupported('the Claude stream engine has no terminal or native client to attach'),
    lease: supported({ humanTakeover: true }),
    snapshot: supported({}),
    archive: supported({ formatVersion: 1, byteFaithful: true }),
    resumeRefTiming: 'spawn',
    placement: 'dedicated',
    instrumentation: 'none',
    /**
     * MODEL AND EFFORT, STICKY, FROM THE NEXT TURN (POD-3081). Each turn opens
     * its own `query()` built from `spec.model`, so a write to the session's
     * policy is read by every turn after it. `permissionMode` is deliberately
     * NOT here — see `runtime.configure()` for why a permission field must not
     * be reachable through a settings verb.
     */
    configure: supported({ fields: ['model', 'effort'], effective: 'next-turn' }),
    usage: unsupported('the current SDK result mapping does not retain normalized usage'),
    openUrl: unsupported('the SDK host does not publish browser-open intents'),
    title: unsupported('the SDK host does not publish a session title'),
    accentColor: unsupported('Claude exposes no per-session accent through the SDK'),
  }
}
