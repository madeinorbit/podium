/**
 * THE LOOPBACK LISTENER FOR SIGN IN WITH CHATGPT (credential management §11
 * "Sign-in"; epic Task 14; POD-8189).
 *
 * OpenAI returns the browser to `http://127.0.0.1:<port>/auth/callback`, which
 * is the person's own computer. A daemon there listens on that address while
 * its machine command `chatgpt.listen` runs (`ChatgptListenCommandBody`) and
 * relays what the browser brought back. The server exchanges the code itself,
 * so the token set never passes through a daemon.
 *
 *  - daemon → server `oauthLoopbackCallback`: the callback's query fields, for
 *    the command `commandId`. Strict: `code`, `state`, the issued `clientId`,
 *    the granted `scope`, or OpenAI's `error`; no other field, so no token can
 *    ride along. The daemon holds it in memory only (the code is a secret) and
 *    sends it again after every connect until it is acknowledged.
 *  - server → daemon `oauthLoopbackCallbackAck`: the machine process applied the
 *    callback of `commandId` (completed the attempt, or found it completed or
 *    refused). The command then ends.
 */

import { z } from 'zod'

const field = (max: number) => z.string().min(1).max(max)

export const OauthLoopbackCallbackMessage = z
  .object({
    type: z.literal('oauthLoopbackCallback'),
    /** The `chatgpt.listen` command whose listener received the return. */
    commandId: z.string().min(1).max(512),
    code: field(4096).optional(),
    state: field(512).optional(),
    clientId: field(256).optional(),
    scope: field(1024).optional(),
    error: field(128).optional(),
    errorDescription: field(1024).optional(),
  })
  .strict()
export type OauthLoopbackCallbackMessage = z.infer<typeof OauthLoopbackCallbackMessage>

export const OauthLoopbackCallbackAckMessage = z.object({
  type: z.literal('oauthLoopbackCallbackAck'),
  /** The `chatgpt.listen` command whose relayed return was applied. */
  commandId: z.string().min(1).max(512),
})
export type OauthLoopbackCallbackAckMessage = z.infer<typeof OauthLoopbackCallbackAckMessage>
