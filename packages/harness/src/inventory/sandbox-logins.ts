/**
 * A PERSON'S LOGIN FOR THEIR CLOUD SANDBOX, ON THE TWO MACHINES (POD-9336; design record
 * docs/design/cloud-sandboxes.md 3.7).
 *
 * THE RULE: a sandbox never signs the person's own machine out. It holds by construction. The
 * machine that has the login sends a copy the adapter builds without the refresh token
 * (`sandboxCopy.project`), so the token a second machine could spend never leaves it; and the
 * sandbox refuses to install anything that is not such a copy.
 *
 * What the sandbox holds is replaced only while it is itself such a copy, or no login at all: a
 * sign-in the person made inside the sandbox carries its own refresh token and stays.
 *
 * Kinds flow as values; no harness is named here.
 */
import { homedir } from 'node:os'
import type { PortableCredentialKind } from '@podium/protocol'
import { harnessHomeEnv, harnessSandboxCopy } from '../registry.js'
import { MAX_CREDENTIAL_BYTES } from './credential-store.js'
import {
  type CredentialHandlerPorts,
  credentialStore,
  guardedOptions,
  layoutFor,
  localFingerprint,
  type PortableCredentialOptions,
  propagationPlacement,
  strictBase64,
} from './credentials.js'

/** An access token that ends sooner is not worth sending: a start would run into its end. */
export const SANDBOX_TOKEN_MIN_LEFT_MS = 10 * 60_000

export type SandboxLoginUnavailable =
  /** No login here, or one of another account. */
  | 'no-login'
  /** The access token has ended (or almost), and the harness did not renew it when asked to. */
  | 'expired'
  /** The login holds nothing a sandbox may have (only logins that renew themselves). */
  | 'nothing-to-copy'

export interface SandboxLoginBundle {
  kind: PortableCredentialKind
  contentBase64: string
  /** Which account it is, for a harness that keeps that in a second file. */
  accountBase64?: string
  expiresAt?: number
}

async function optionsFor(
  ports: CredentialHandlerPorts,
  kind: PortableCredentialKind,
  homeId?: string,
): Promise<PortableCredentialOptions | undefined> {
  const options = await guardedOptions(ports)
  if (homeId === undefined) {
    return { ...options, ...(await propagationPlacement(ports, kind, options.env)) }
  }
  const harness = layoutFor(kind)?.harness
  const dir = ports.homeLoginDir?.(homeId)
  const homeEnv = harness && dir ? harnessHomeEnv(harness, dir) : undefined
  return homeEnv ? { ...options, realHome: false, env: { ...options.env, ...homeEnv } } : undefined
}

/** The person's machine: its login of `kind` as a sandbox may hold it. */
export async function handleSandboxLoginExport(
  ports: CredentialHandlerPorts,
  input: { kind: PortableCredentialKind; expectedFingerprint?: string; homeId?: string },
  now: number = Date.now(),
): Promise<{ bundle: SandboxLoginBundle } | { unavailable: SandboxLoginUnavailable }> {
  const found = layoutFor(input.kind)
  const copy = found && harnessSandboxCopy(found.harness)
  if (!found || copy?.kind !== input.kind) return { unavailable: 'nothing-to-copy' }
  const home = ports.homeDir ?? homedir()
  const options = await optionsFor(ports, input.kind, input.homeId)
  if (!options) return { unavailable: 'no-login' }
  if (
    input.expectedFingerprint !== undefined &&
    localFingerprint(found.section, home, options) !== input.expectedFingerprint
  ) {
    return { unavailable: 'no-login' }
  }
  const answer = await copyOf(found, copy, input.kind, home, options, now)
  if (!('unavailable' in answer) || answer.unavailable !== 'expired' || !ports.renewLogin) {
    return answer
  }
  // The person's own harness renews its login, in its own file (POD-9360); Podium never does.
  // Whatever comes of that, the file is read again and says it.
  await ports.renewLogin(found.harness, input.homeId).catch(() => {})
  return await copyOf(found, copy, input.kind, home, options, now)
}

/** The login as the file holds it now, as a sandbox may have it. */
async function copyOf(
  found: NonNullable<ReturnType<typeof layoutFor>>,
  copy: NonNullable<ReturnType<typeof harnessSandboxCopy>>,
  kind: PortableCredentialKind,
  home: string,
  options: PortableCredentialOptions,
  now: number,
): Promise<{ bundle: SandboxLoginBundle } | { unavailable: SandboxLoginUnavailable }> {
  const read = await credentialStore(found.section, found.file, home, options).read()
  if (read.state === 'absent') return { unavailable: 'no-login' }
  if (read.state === 'unavailable') throw new Error(`credential store unavailable: ${read.reason}`)
  try {
    if (read.contents.length > MAX_CREDENTIAL_BYTES) return { unavailable: 'no-login' }
    const text = read.contents.toString('utf8')
    const projected = copy.project(text)
    // The adapter's own judge has the last word before anything leaves this machine.
    if (!projected || !copy.isCopy(projected.contents)) return { unavailable: 'nothing-to-copy' }
    if (
      projected.expiresAt !== undefined &&
      projected.expiresAt < now + SANDBOX_TOKEN_MIN_LEFT_MS
    ) {
      return { unavailable: 'expired' }
    }
    const account = await accountOf(copy.account, home, options)
    return {
      bundle: {
        kind,
        contentBase64: Buffer.from(projected.contents, 'utf8').toString('base64'),
        ...(account ? { accountBase64: account } : {}),
        ...(projected.expiresAt !== undefined ? { expiresAt: projected.expiresAt } : {}),
      },
    }
  } finally {
    read.contents.fill(0)
  }
}

async function accountOf(
  account: NonNullable<ReturnType<typeof harnessSandboxCopy>>['account'],
  home: string,
  options: PortableCredentialOptions,
): Promise<string | undefined> {
  const found = account && layoutFor(account.kind)
  if (!account || !found) return undefined
  const read = await credentialStore(found.section, found.file, home, options).read()
  if (read.state !== 'present') return undefined
  const projected = account.project(read.contents.toString('utf8'))
  return projected && Buffer.from(JSON.stringify(projected), 'utf8').toString('base64')
}

/** The sandbox: put the copy where this machine's own login lives. */
export async function handleSandboxLoginInstall(
  ports: CredentialHandlerPorts,
  input: { bundle: SandboxLoginBundle },
): Promise<{ installed: true } | { preserved: true }> {
  const { bundle } = input
  const found = layoutFor(bundle.kind)
  const copy = found && harnessSandboxCopy(found.harness)
  if (!found || copy?.kind !== bundle.kind) throw new Error(`no sandbox login of ${bundle.kind}`)
  const incoming = strictBase64(bundle.contentBase64).toString('utf8')
  if (!copy.isCopy(incoming)) {
    throw new Error('refused: a sandbox never holds a login that can renew itself')
  }
  const home = ports.homeDir ?? homedir()
  const options = (await optionsFor(ports, bundle.kind)) as PortableCredentialOptions
  const store = credentialStore(found.section, found.file, home, options)
  const current = await store.read()
  if (current.state === 'unavailable') {
    throw new Error(`credential store unavailable: ${current.reason}`)
  }
  const before = current.state === 'present' ? current.contents.toString('utf8') : undefined
  const signedInHere =
    before !== undefined && !copy.merge && !copy.isCopy(before) && found.file.validate(before)
  if (signedInHere) return { preserved: true }
  const content = before !== undefined && copy.merge ? copy.merge(before, incoming) : incoming
  // The compare-and-swap of a guarded install: only the file judged above is replaced, so a
  // sign-in that lands in between wins.
  const installed = await store.guardedInstall(Buffer.from(content, 'utf8'), {
    valid: (now) => now !== before,
    compareFreshness: () => 1,
  })
  if (!installed) return { preserved: true }
  if (bundle.accountBase64 && copy.account) {
    await mergeAccount(copy.account.kind, bundle.accountBase64, home, options)
  }
  try {
    await ports.reportInventory()
  } catch {
    // A failed re-probe must not fail the answer.
  }
  return { installed: true }
}

/** Name the account in the harness's state file, keeping everything else in it. */
async function mergeAccount(
  kind: PortableCredentialKind,
  accountBase64: string,
  home: string,
  options: PortableCredentialOptions,
): Promise<void> {
  const found = layoutFor(kind)
  if (!found) return
  const account = JSON.parse(strictBase64(accountBase64).toString('utf8')) as object
  const store = credentialStore(found.section, found.file, home, options)
  const read = await store.read()
  let local: object = {}
  if (read.state === 'present') {
    try {
      const value: unknown = JSON.parse(read.contents.toString('utf8'))
      if (value && typeof value === 'object' && !Array.isArray(value)) local = value
    } catch {
      return
    }
  }
  await store.install(Buffer.from(`${JSON.stringify({ ...local, ...account }, null, 2)}\n`))
}
