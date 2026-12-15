import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppRouter } from './router'
import { startServer } from './server'
import { installSetupEnrollmentParent } from './test-support/setup-enrollment-parent'

/**
 * REGRESSION (#1148): what `setup.complete` STORES and what `/auth/login` VERIFIES have to be
 * the same string, and storing it has to leave the caller a way back in.
 *
 * Two separate bugs, both only visible through an assembled server:
 *
 *   - `complete()` trimmed the password before hashing it. Nothing else in the product trims —
 *     the login route verifies the raw body and `auth.setPassword` hashes the raw string — so a
 *     password pasted with a leading or trailing space was stored as a string its owner could
 *     never type again, and Settings → Access and Settings → Account stored DIFFERENT
 *     credentials for identical keystrokes.
 *   - The password is written LAST in `complete()`, and the instant it lands
 *     `credentialsRequired()` flips and the one-member open-mode admission closes.
 *     The caller that just made the write is unauthenticated on its very next request, so the
 *     web step's `onSaved()` reload 401'd on a URL write that had already committed. The fix
 *     lives in the client (network-step.tsx re-logs-in immediately), and it only works if the
 *     credential just stored is one this route accepts — which is what the third case pins.
 *
 * A REAL BOOTED SERVER on purpose, per #1144: the router unit tests build their caller context
 * by hand, so they cannot see either the guard closing or the credential that closed it.
 */
const priorStateDir = process.env.PODIUM_STATE_DIR!
/** Surrounding whitespace is the whole point — the ordinary paste-from-a-password-manager case. */
const PASSWORD = '  spaced secret  '
const PUBLIC_URL = 'https://box.tail.ts.net'

describe('setup.complete stores the password it was given', () => {
  let stateDir: string
  let handle: Awaited<ReturnType<typeof startServer>>
  let trpc: ReturnType<typeof createTRPCClient<AppRouter>>
  let parent: ReturnType<typeof installSetupEnrollmentParent>
  let cookie = ''
  const url = (path: string): string => `http://127.0.0.1:${handle.port}${path}`
  const login = (password: string): Promise<Response> =>
    fetch(url('/auth/login'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    })

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-setup-password-'))
    // Configured before boot for the same reason as server.context-users.test.ts: an empty
    // state dir reads as `unconfigured` and the readiness boundary answers every MUTATION
    // with 503 before it can reach the command under test.
    writeFileSync(
      join(stateDir, 'config.json'),
      JSON.stringify({ configVersion: 2, mode: 'all-in-one', persistence: 'systemd' }),
    )
    process.env.PODIUM_STATE_DIR = stateDir
    // Supervised children must enroll through their private parent channel.
    parent = installSetupEnrollmentParent(stateDir)
    handle = await startServer({
      apiAndMachineInOneProcessForTests: true,
      skipSyncWorkerForTests: true,
      port: 0,
    })
    trpc = createTRPCClient<AppRouter>({
      links: [httpBatchLink({ headers: TRPC_REQUEST_HEADERS, url: url('/trpc') })],
    })
  })

  afterAll(async () => {
    await handle?.close()
    parent?.dispose()
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(stateDir, { recursive: true, force: true })
  })

  it('refuses a closed parent channel without activating the password', async () => {
    parent.setConnected(false)
    try {
      await expect(
        trpc.setup.complete.mutate({ publicUrl: PUBLIC_URL, password: PASSWORD }),
      ).rejects.toMatchObject({
        // Unexpected failures cross HTTP as a log reference; the parent-channel
        // detail stays in the server log. Admission must still remain open below.
        message: expect.stringMatching(
          /^The server could not complete this request; the server log has the details \(reference: [0-9a-f-]{36}\)$/,
        ),
        data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
      })
      // A premature password write would close this unauthenticated client.
      await expect(trpc.setup.info.query()).resolves.toBeDefined()
      expect(parent.actions).toEqual([])
    } finally {
      parent.setConnected(true)
    }
  })

  /**
   * With the parent connected, this call CLOSES the guard: the sole active member's
   * local open-mode admission ends when the password lands, so the writing client
   * must authenticate again. The rejected call above must not close it early.
   */
  it('accepts a whitespace-surrounded password from the reachability step', async () => {
    await expect(
      trpc.setup.complete.mutate({ publicUrl: PUBLIC_URL, password: PASSWORD }),
    ).resolves.toMatchObject({ publicUrl: PUBLIC_URL })
    expect(parent.actions).toEqual(['prepare', 'confirm'])
  })

  it('verifies that password against the exact string that was entered', async () => {
    const res = await login(PASSWORD)
    expect(res.status).toBe(200)
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).not.toBe('')
  })

  /** The half of the bug a trim-at-login "fix" would have hidden rather than removed. */
  it('does not accept the trimmed form of that password', async () => {
    expect((await login(PASSWORD.trim())).status).toBe(401)
  })

  /**
   * The lockout, and the way out of it. The client that made the write above can no longer read
   * its own result — which is why network-step.tsx logs in immediately after a `complete` that
   * carried a password rather than calling `onSaved()` straight into a 401.
   */
  it('locks the writing client out until it presents the new credential', async () => {
    expect((await fetch(url('/trpc/setup.info'), { headers: TRPC_REQUEST_HEADERS })).status).toBe(
      401,
    )

    const res = await fetch(url('/trpc/setup.info'), {
      headers: { ...TRPC_REQUEST_HEADERS, cookie },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { result: { data: { publicUrl: string } } }
    expect(body.result.data.publicUrl).toBe(PUBLIC_URL)
  })
})
