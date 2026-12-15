/** Device sign-ins: list, end, create (specification, section 2.7). No token and no hash leaves here. */
import { retireSessionCookie } from './retired-cookies'
import type { Runtime } from './runtime'
import { signToken } from './secrets'
import {
  deleteEarlierSignInsOfDevice,
  deleteEarlierSignInsOfDeviceBut,
  deleteSignIn,
  deleteSignInOfAccount,
  deleteSignInsOfAccount,
  deleteSignInsOfAccountExcept,
  detachSignIn,
  type SignInRow,
  signInById,
  signInsOfAccount,
} from './statements'
import {
  type DeviceKind,
  type DeviceSignIn,
  type DeviceSignInOperations,
  IdentityRefused,
} from './types'

export function toDeviceSignIn(row: SignInRow, current: string | undefined): DeviceSignIn {
  return {
    id: row.id,
    accountId: row.accountId,
    kind: row.kind as DeviceKind,
    deviceName: row.deviceName ?? '',
    platform: row.platform ?? 'unknown',
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    current: row.id === current,
  }
}

export function deviceSignInOperations(runtime: Runtime): DeviceSignInOperations {
  return {
    async listForAccount(accountId, current) {
      const rows = await signInsOfAccount(runtime.db()).run({ accountId, now: runtime.now() })
      return rows.map((row) => toDeviceSignIn(row, current))
    },

    async isFresh(id, accountId) {
      const now = runtime.now()
      const [row] = await signInById(runtime.db()).run({ id, now })
      return Boolean(
        row?.accountId === accountId &&
          row.authenticatedAt &&
          now.getTime() - row.authenticatedAt.getTime() < 10 * 60_000,
      )
    },

    async revoke(id, guard) {
      const [ended] = guard
        ? await deleteSignInOfAccount(runtime.db()).run({ id, accountId: guard.byAccount })
        : await deleteSignIn(runtime.db()).run({ id })
      return { revoked: ended !== undefined, accountId: ended?.accountId ?? null }
    },

    async revokeAllForAccount(accountId, except) {
      if (except === undefined) {
        const ended = await deleteSignInsOfAccount(runtime.db()).run({ accountId })
        return ended.map((row) => row.id)
      }
      // The kept sign-in must not end with a source this call ends.
      return await runtime.transaction(async () => {
        await detachSignIn(runtime.db()).run({ id: except, accountId })
        const ended = await deleteSignInsOfAccountExcept(runtime.db()).run({ accountId, except })
        return ended.map((row) => row.id)
      })
    },

    async create(accountId, device, delivery, facts, life, origin) {
      const configuration = runtime.configurationFor(facts)
      if (!configuration || (delivery === 'bearer' && facts.scheme !== 'https')) {
        throw new IdentityRefused('https_required')
      }
      const session = await runtime.library.internalAdapter.createSession(
        accountId,
        false,
        {
          ipAddress: facts.clientAddress ?? '',
          userAgent: '',
          deviceKind: device.kind,
          deviceName: device.name ?? null,
          deviceId: device.deviceId ?? null,
          platform: device.platform ?? null,
          fixedExpiry: life?.fixed ?? false,
          ...(life ? { expiresAt: life.expiresAt } : {}),
          ...(origin
            ? {
                authenticatedAt: origin.authenticatedAt,
                sourceSignInId: origin.sourceSignInId ?? null,
              }
            : {}),
        },
        // Our values win over the library's defaults, the expiry included.
        true,
      )
      if (!session) throw new Error('identity: the device sign-in was not created')
      if (device.deviceId) {
        const earlier = { accountId, deviceId: device.deviceId, except: session.id }
        if (origin?.sourceSignInId) {
          await deleteEarlierSignInsOfDeviceBut(runtime.db()).run({
            ...earlier,
            source: origin.sourceSignInId,
          })
        } else {
          await deleteEarlierSignInsOfDevice(runtime.db()).run(earlier)
        }
      }
      const headers = new Headers()
      if (delivery === 'cookie') {
        headers.append(
          'set-cookie',
          runtime.sessionCookie(configuration, session.token, session.expiresAt),
        )
        retireSessionCookie(runtime.config.hosts, headers)
      }
      return {
        deviceSignInId: session.id,
        accountId,
        expiresAt: session.expiresAt,
        headers,
        bearer: delivery === 'bearer' ? signToken(session.token, runtime.config.secret) : null,
      }
    },
  }
}
