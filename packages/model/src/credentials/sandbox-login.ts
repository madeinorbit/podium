/**
 * HOW A HARNESS GETS SIGNED IN IN A CLOUD SANDBOX, IN ONE SENTENCE (POD-9336; design record
 * docs/design/cloud-sandboxes.md 3.7), for the person who picks "Cloud" for it. The way is the
 * harness adapter's declaration, served to clients as its descriptor's `sandboxLogin`.
 */

import { LOGIN_OPTIONAL_HARNESS_KINDS } from '../entities/agent'
import type { CredentialView } from '../entities/credential'
import type { Inventory } from '../entities/machine'
import { CREDENTIAL_TYPES, isCredentialTypeId } from './types'

export const SANDBOX_LOGIN_WAYS = ['access-token', 'keys', 'sign-in'] as const
export type SandboxLoginWay = (typeof SANDBOX_LOGIN_WAYS)[number]

export function sandboxLoginSentence(way: SandboxLoginWay, harness: string): string {
  switch (way) {
    case 'access-token':
      return `Uses your ${harness} login from one of your machines while it is connected. That machine stays signed in.`
    case 'keys':
      return `Uses the API keys saved in ${harness} on one of your machines.`
    case 'sign-in':
      return `Asks you to sign in to ${harness} in the sandbox.`
  }
}

interface LoginMachine {
  owned?: boolean
  online: boolean
  cloud?: unknown
  revokedAt?: string | null
  inventory?: Inventory
}

type LoginCredential = Pick<
  CredentialView,
  'access' | 'type' | 'status' | 'identity' | 'nativeLogin' | 'expiresAt'
> & { id: string }

/** What can sign in to a *new* sandbox, from the member's visible records.
 * A key that wasn't chosen is never a default. Only the server can say if
 * the source can actually hand over a fresh login when the session starts. */
export function sandboxLoginStatus(
  agent: {
    kind: string
    label: string
    sandboxLogin?: SandboxLoginWay | undefined
    accepts: readonly { type: string }[]
  },
  credentials: readonly LoginCredential[],
  machines: readonly LoginMachine[],
  chosen: string | undefined,
  now: number,
): { label: string; description: string } {
  const way = agent.sandboxLogin ?? 'sign-in'
  const description = sandboxLoginSentence(way, agent.label)
  const choices = credentials.filter(
    (c) => c.status !== 'revoked' && agent.accepts.some((a) => a.type === c.type),
  )
  const selected = choices.find((c) => c.id === chosen)
  const usable = (c: LoginCredential) =>
    c.status === 'ok' && (!c.expiresAt || Date.parse(c.expiresAt) > now)
  const vault = (c: LoginCredential) =>
    isCredentialTypeId(c.type) && CREDENTIAL_TYPES[c.type].store === 'vault'
  const choose = {
    label: 'Choose a login',
    description: 'Set a default in Credentials or choose a login when you start the agent.',
  }
  if (chosen && (!selected || !usable(selected)))
    return {
      label: 'Needs attention',
      description: 'Renew or change the default in Credentials.',
    }
  const subscriptions = choices.filter(
    (c) =>
      c.access === 'owner' &&
      usable(c) &&
      vault(c) &&
      isCredentialTypeId(c.type) &&
      CREDENTIAL_TYPES[c.type].renewal !== 'none',
  )
  if (selected ? vault(selected) : subscriptions.length === 1)
    return {
      label: 'Ready',
      description: selected
        ? 'Uses your default credential from the vault.'
        : 'Uses your subscription from the vault.',
    }
  if (way === 'sign-in') return { label: 'Sign in at start', description }
  const accounts = new Map<string, boolean>()
  for (const machine of machines) {
    if (!machine.owned || machine.cloud || machine.revokedAt) continue
    const source = machine.inventory?.agents.find((a) => a.kind === agent.kind)
    if (!source) continue
    if (way === 'keys') {
      if (source.login.state === 'in')
        accounts.set('keys', machine.online || !!accounts.get('keys'))
      continue
    }
    for (const login of [
      source.login,
      ...(source.logins ?? []).filter((item) => item.homeId !== 'default'),
    ]) {
      const account = login.identity?.fingerprint
      if (login.state !== 'in' || !account) continue
      if (selected && account !== selected.identity.fingerprint) continue
      accounts.set(account, machine.online || !!accounts.get(account))
    }
  }
  if (way === 'access-token' && !selected) {
    const preferred = choices.filter(
      (c) =>
        c.access === 'owner' &&
        c.nativeLogin?.useOnMyMachines &&
        c.identity.fingerprint &&
        accounts.has(c.identity.fingerprint),
    )
    const only = preferred.length === 1 && preferred[0]?.identity.fingerprint
    if (only) return machineLogin(!!accounts.get(only), description)
    if (
      accounts.size > 1 ||
      choices.some(
        (c) =>
          c.nativeLogin?.useOnMyMachines === false &&
          c.identity.fingerprint &&
          accounts.has(c.identity.fingerprint),
      )
    )
      return choose
  }
  if (accounts.size) return machineLogin([...accounts.values()].some(Boolean), description)
  if (LOGIN_OPTIONAL_HARNESS_KINDS.some((kind) => kind === agent.kind))
    return {
      label: 'Ready',
      description: `${agent.label} can start without a login. Choose a key to use a paid model.`,
    }
  if (!selected && choices.some((c) => usable(c) && vault(c))) return choose
  return {
    label: 'Sign in at start',
    description: `Sign in to ${agent.label} in the sandbox or on one of your machines first.`,
  }
}

function machineLogin(connected: boolean, description: string) {
  return connected
    ? { label: 'Ready', description }
    : {
        label: 'Connect a machine',
        description: 'Bring the machine with this login online before you start the agent.',
      }
}
