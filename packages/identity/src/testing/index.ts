/**
 * The shared identity suite (people and sign-in specification, section 10).
 *
 * One suite, two legs: the open-source repository runs it on SQLite with the
 * server's own store, podium-cloud runs it on Postgres. Every case runs on both
 * databases, under the self-hosted and under the cloud configuration.
 *
 * The suite imports no test runner. The leg passes its runner's functions, so a
 * leg in another repository registers the cases with its own runner.
 *
 * Two people throughout: Alice and Bob. Alice is the untouched control wherever
 * a case changes Bob, and the other way round.
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { createAuthEndpoint } from '@better-auth/core/api'
import { runWithTransaction } from '@better-auth/core/context'
import { createRateLimitKey } from '@better-auth/core/utils/ip'
import { createEmailVerificationToken } from 'better-auth/api'
import { buildIdentity } from '../core'
import { saveCode } from '../expiry'
import type { Runtime } from '../runtime'
import {
  generatedIdentifier,
  isGeneratedIdentifier,
  sha256Hex,
  signToken,
  storedTokenForm,
} from '../secrets'
import { STAND_IN_EMAIL } from '../sign-in'
import { claimPairingCode, decideCode, signInById } from '../statements'
import {
  type Account,
  type Capabilities,
  type ConnectionFacts,
  type IdentityConfig,
  type IdentityCore,
  type IdentityDatabase,
  IdentityRefused,
  type IssuedSignIn,
  type MemberRows,
  type WorkspaceIdentity,
} from '../types'
import { MEMBERSHIP_SUITE_CASES, membershipCases } from './memberships'

export const IDENTITY_SUITE_CASES = [
  'self sign-up off refuses the library sign-up; an account is created server-side',
  'password sign-in, a wrong password and sign-out; an existing edition hash verifies',
  'the stored device sign-in token opens nothing',
  'a cookie and a signed bearer resolve to the same account in one statement',
  'renewal extends the expiry and keeps the token; a fixed expiry is never renewed',
  'the device list marks the current sign-in; revoking one ends that one only',
  'a one-time code works once and expires; an account with no login method signs in by code',
  'a receiver-bound code needs the right verifier; the fifth wrong one denies it',
  'a hand-over: begin, authorise, redeem; it ends with the authorising sign-in',
  'password-reset codes require local accounts; a reset sets the password once and ends sign-ins',
  'the capability list of the self-hosted and of the cloud configuration',
  'plain HTTP that is not same-machine is refused; the two cookie names',
  'library writes inside a package transaction roll back with it',
  'a hand-over or a phone pairing keeps its source’s authentication time and ends with its source',
  ...MEMBERSHIP_SUITE_CASES,
] as const

/** The test functions of whichever runner executes the leg. The suite imports no runner. */
export interface SuiteRunner {
  describe(name: string, fn: () => void): void
  it(name: string, fn: () => Promise<void>, timeout?: number): void
  beforeEach(fn: () => Promise<void>): void
  afterEach(fn: () => Promise<void>): void
  // biome-ignore lint/suspicious/noExplicitAny: the matcher object of the leg's runner
  expect: (value: unknown) => any
}

export interface MemberRowState {
  memberId: string
  /** A leg whose member rows cannot tell removed from disabled answers 'disabled' for both. */
  state: 'active' | 'disabled' | 'removed'
  role: 'admin' | 'member' | 'support'
  accountId: string | null
  /** The membership version last applied to the row. */
  version: number
  /** The member's authorization generation. */
  generation: number
  name: string
  email: string | null
}

/** The logical tables a leg can read raw, to assert what is stored. */
export type StoredTable =
  | 'user'
  | 'account'
  | 'session'
  | 'oneTimeCode'
  | 'membership'
  | 'invitation'

export interface OpenedDatabase {
  database: IdentityDatabase
  memberRows: MemberRows & { read(memberId: string): Promise<MemberRowState | undefined> }
  /** Raw read of a column (its database name), to assert what is stored. */
  stored(table: StoredTable, column: string): Promise<unknown[]>
  /** How many statements reached the driver so far. */
  statements(): number
  /** PostgreSQL legs expose overlap, so concurrent accepts cannot silently serialize. */
  maximumConcurrentTransactions?(): number
  /** Hold the next two PostgreSQL transactions open until both begin. */
  armConcurrentTransactions?(): void
  close(): Promise<void>
}

export interface SuiteHarness {
  name: 'sqlite' | 'postgres'
  /** A fresh, migrated, empty database for one case, and its member rows. */
  open(): Promise<OpenedDatabase>
  /**
   * The self-hosted edition's password functions. The SQLite leg passes the
   * server's own; without them the suite uses a stand-in of the same shape.
   */
  passwordHashing?: NonNullable<IdentityConfig['passwordHashing']>
  /**
   * How the leg's member rows mint an id. The SQLite leg passes the server's
   * own; without it the suite uses a stand-in of the same shape.
   */
  newMemberId?: () => string
}

export interface IdentitySuiteRun {
  /**
   * The names of the cases that ran to their end under both configurations,
   * for the leg's own "every case ran" test.
   */
  casesRun(): string[]
}

const SECRET = 'identity-suite-secret-identity-suite-secret-01'
const ALICE_PASSWORD = 'alice correct horse battery'
const BOB_PASSWORD = 'bob staple tractor window'
const DAY = 86_400_000

/** A stand-in for an edition's own password functions: scrypt, in its own format. */
const standInHashing: NonNullable<IdentityConfig['passwordHashing']> = {
  hash: (password) =>
    new Promise((resolve, reject) => {
      const salt = randomBytes(16)
      scrypt(password, salt, 32, (error, key) =>
        error ? reject(error) : resolve(`suite$${salt.toString('hex')}$${key.toString('hex')}`),
      )
    }),
  isHash: (value) => /^suite\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(value),
  verify: ({ password, hash }) =>
    new Promise((resolve, reject) => {
      const [tag, salt, key] = hash.split('$')
      if (tag !== 'suite' || !salt || !key) return resolve(false)
      scrypt(password, Buffer.from(salt, 'hex'), 32, (error, derived) =>
        error ? reject(error) : resolve(timingSafeEqual(derived, Buffer.from(key, 'hex'))),
      )
    }),
}

/** A stand-in for the server's member ids: the prefix and 27 characters. */
const standInMemberId = () => `mem_${randomBytes(21).toString('base64url').slice(0, 27)}`

type Edition = 'self-hosted' | 'cloud'

interface Sent {
  to: string
  subject: string
  text: string
}

export const SUITE_SELF_HOSTED_CAPABILITIES: Capabilities = {
  version: 1,
  passwordSignIn: true,
  providers: [],
  selfSignUp: false,
  invitationDelivery: 'link',
  passwordReset: 'admin-link',
  emailVerification: false,
  organisations: false,
  sameMachineSignIn: true,
  adminSignOutEverywhere: true,
  adminEndDeviceSignIn: true,
  accountUrl: null,
}

export const SUITE_CLOUD_CAPABILITIES: Capabilities = {
  version: 1,
  passwordSignIn: true,
  providers: ['google', 'github'],
  selfSignUp: true,
  invitationDelivery: 'mail',
  passwordReset: 'mail',
  emailVerification: true,
  organisations: true,
  sameMachineSignIn: false,
  adminSignOutEverywhere: false,
  adminEndDeviceSignIn: false,
  accountUrl: 'https://app.podium.test/account',
}

/** The two edition configurations of specification section 2.1, on the leg's database. */
function editionConfig(
  edition: Edition,
  harness: SuiteHarness,
  database: IdentityDatabase,
  clock: () => Date,
  mailbox: Sent[],
): IdentityConfig {
  if (edition === 'self-hosted') {
    return {
      database,
      secret: SECRET,
      loginMethods: { password: true },
      mail: null,
      selfSignUp: false,
      accounts: 'local',
      hosts: { kind: 'self-hosted' },
      sameMachine: { waived: () => false },
      passwordHashing: harness.passwordHashing ?? standInHashing,
      rateLimit: { storage: 'database' },
      newMemberId: harness.newMemberId ?? standInMemberId,
      now: clock,
    }
  }
  let minted = 0
  return {
    database,
    secret: SECRET,
    loginMethods: {
      password: true,
      google: { clientId: 'suite-google', clientSecret: 'suite-google-secret' },
      github: { clientId: 'suite-github', clientSecret: 'suite-github-secret' },
    },
    mail: {
      async send(message) {
        mailbox.push(message)
      },
    },
    selfSignUp: true,
    accounts: 'shared',
    hosts: {
      kind: 'fixed',
      authUrl: 'https://api.podium.test',
      appOrigin: 'https://app.podium.test',
    },
    sameMachine: null,
    rateLimit: { storage: 'database' },
    libraryRoutes: {
      basePath: '/platform/auth',
      // The capability list reads the organisation extension by its id. The
      // extension itself needs the cloud's organisation tables, which are not
      // this package's, so the suite stands a bare one in.
      extensions: [{ id: 'organization' }],
    },
    generateId: (model) => `${model}_${++minted}_${randomBytes(9).toString('base64url')}`,
    newMemberId: harness.newMemberId ?? standInMemberId,
    now: clock,
  }
}

export function identitySuite(runner: SuiteRunner, harness: SuiteHarness): IdentitySuiteRun {
  const { describe, it, beforeEach, afterEach, expect } = runner
  /** Case name to the editions it ran under. */
  const ran = new Map<string, Set<string>>()

  for (const edition of ['self-hosted', 'cloud'] as const) {
    describe(`identity suite on ${harness.name}, ${edition} configuration`, () => {
      let opened: Awaited<ReturnType<SuiteHarness['open']>>
      let core: IdentityCore
      let runtime: Runtime
      let workspace: WorkspaceIdentity
      let alice: Account
      let bob: Account
      let mailbox: Sent[]
      /** Milliseconds the package's clock runs ahead of the real one. */
      let ahead = 0
      let addresses = 0

      const clock = () => new Date(Date.now() + ahead)
      /** An HTTPS request from a client address of its own, so one case never exhausts another's budget. */
      const https = (): ConnectionFacts => {
        addresses += 1
        return {
          scheme: 'https',
          sameMachine: false,
          clientAddress: `10.${(addresses >> 16) & 255}.${(addresses >> 8) & 255}.${addresses & 255}`,
        }
      }
      const loopback = (): ConnectionFacts => ({
        scheme: 'http',
        sameMachine: true,
        clientAddress: '127.0.0.1',
      })
      const plainNetwork = (): ConnectionFacts => ({
        scheme: 'http',
        sameMachine: false,
        clientAddress: '192.168.1.20',
      })

      const issued = (value: unknown): IssuedSignIn => {
        expect(typeof value === 'object' && value !== null && 'deviceSignInId' in value).toBe(true)
        return value as IssuedSignIn
      }
      /** The `name=value` pair of the session cookie an issued sign-in set. */
      const cookiePair = (signIn: IssuedSignIn): string => {
        const cookie = signIn.headers.getSetCookie().find((c) => c.includes('session_token'))
        expect(cookie === undefined).toBe(false)
        return (cookie as string).split(';')[0] as string
      }
      /** The signed value (token.signature) of a sign-in, however it was delivered. */
      const signedValue = (signIn: IssuedSignIn): string => {
        if (signIn.bearer) return signIn.bearer
        const pair = cookiePair(signIn)
        return decodeURIComponent(pair.slice(pair.indexOf('=') + 1))
      }
      const rawToken = (signIn: IssuedSignIn): string => {
        const signed = signedValue(signIn)
        return signed.slice(0, signed.lastIndexOf('.'))
      }
      const withCookie = (pair: string) =>
        new Request('https://unused.invalid/', { headers: { cookie: pair } })
      const withBearer = (signed: string) =>
        new Request('https://unused.invalid/', { headers: { authorization: `Bearer ${signed}` } })
      const requestOf = (signIn: IssuedSignIn) =>
        signIn.bearer ? withBearer(signIn.bearer) : withCookie(cookiePair(signIn))
      /** The account a sign-in resolves to over HTTPS, or the kind of refusal. */
      const resolved = async (signIn: IssuedSignIn): Promise<string> => {
        const resolution = await core.credentials.resolve(requestOf(signIn), https())
        return resolution.kind === 'device-sign-in' ? resolution.accountId : resolution.kind
      }
      const signInAs = async (
        email: string,
        password: string,
        delivery: 'cookie' | 'bearer' = 'cookie',
      ) =>
        await core.signIn.password(
          {
            email,
            password,
            device: { kind: delivery === 'bearer' ? 'phone' : 'browser' },
            delivery,
          },
          https(),
        )
      const refusedWith = async (run: () => Promise<unknown>): Promise<string> => {
        try {
          await run()
        } catch (error) {
          return error instanceof IdentityRefused ? error.code : `threw ${String(error)}`
        }
        return 'did not throw'
      }

      /**
       * Makes an account an active member of the workspace. A local account
       * signs in only while it has an active membership, so every person of
       * these cases is a member: Alice the first admin, the others invited by
       * the host and accepted.
       */
      const admit = async (account: Account): Promise<void> => {
        if (edition === 'cloud')
          await runtime.library.internalAdapter.updateUser(account.id, { emailVerified: true })
        const ref = { kind: 'existing' as const, accountId: account.id }
        if ((await workspace.memberships.list()).length === 0) {
          await workspace.memberships.adopt({
            by: 'setup',
            role: 'admin',
            status: 'active',
            account: ref,
          })
          return
        }
        const { invitation } = await workspace.memberships.invite({
          actor: { system: 'host' },
          role: 'member',
          ...(edition === 'cloud' ? { email: account.email! } : {}),
        })
        await workspace.memberships.accept({ token: invitation.token, account: ref })
      }

      beforeEach(async () => {
        ahead = 0
        mailbox = []
        opened = await harness.open()
        const built = await buildIdentity(
          editionConfig(edition, harness, opened.database, clock, mailbox),
        )
        core = built.core
        runtime = built.runtime
        workspace = core.workspace('local', { rows: opened.memberRows, sameDatabase: true })
        alice = await core.accounts.create({
          name: 'Alice',
          email: 'alice@example.test',
          password: ALICE_PASSWORD,
        })
        bob = await core.accounts.create({
          name: 'Bob',
          email: 'bob@example.test',
          password: BOB_PASSWORD,
        })
        await admit(alice)
        await admit(bob)
      })
      afterEach(async () => {
        await opened.close()
      })

      const test = (index: number, fn: () => Promise<void>) => {
        const name = IDENTITY_SUITE_CASES[index] as string
        it(name, async () => {
          await fn()
          ran.set(name, (ran.get(name) ?? new Set()).add(edition))
        }, 20_000)
      }

      // 1 -----------------------------------------------------------------
      test(0, async () => {
        const before = (await opened.stored('user', 'email')).length
        const configuration = runtime.configurationFor(https())
        expect(configuration === undefined).toBe(false)
        const { response } = await runtime.callLibrary(configuration as never, {
          method: 'POST',
          path: '/sign-up/email',
          facts: https(),
          body: { name: 'Mallory', email: 'mallory@example.test', password: 'mallory password 1' },
        })
        if (edition === 'self-hosted') {
          // Self sign-up is off: the library refuses and creates no row.
          expect(response.ok).toBe(false)
          expect((await opened.stored('user', 'email')).length).toBe(before)
          expect(await core.accounts.byEmail('mallory@example.test')).toBe(undefined)
        } else {
          // The cloud lets a person sign up, and mails them to verify.
          expect(response.ok).toBe(true)
          expect((await opened.stored('user', 'email')).length).toBe(before + 1)
          expect(mailbox.some((mail) => mail.to === 'mallory@example.test')).toBe(true)
        }

        // Server-side creation needs no sign-up, in either edition.
        const carol = await core.accounts.create({ name: 'Carol', email: ' Carol@Example.Test ' })
        expect(carol.email).toBe('carol@example.test')
        expect((await core.accounts.get(carol.id))?.name).toBe('Carol')
        expect(await core.accounts.hasPassword(carol.id)).toBe(false)

        // A person without an address gets a generated identifier that is never shown.
        const dave = await core.accounts.create({ name: 'Dave' })
        expect(dave.email).toBe(null)
        const identifiers = (await opened.stored('user', 'email')) as string[]
        expect(identifiers.filter((value) => isGeneratedIdentifier(value)).length).toBe(1)
        expect(
          await refusedWith(() =>
            core.accounts.create({ name: 'Eve', email: 'eve@no-email.invalid' }),
          ),
        ).toBe('email-invalid')
        expect(
          await refusedWith(() =>
            core.accounts.create({ name: 'Al', email: 'alice@example.test' }),
          ),
        ).toBe('email-taken')
        // A generated identifier becomes a real address, and never the reverse.
        await core.accounts.setEmail(dave.id, 'dave@example.test')
        expect((await core.accounts.get(dave.id))?.email).toBe('dave@example.test')
        expect(await refusedWith(() => core.accounts.setEmail(dave.id, 'bob@example.test'))).toBe(
          'email-taken',
        )
        // Alice is untouched.
        expect((await core.accounts.get(alice.id))?.email).toBe('alice@example.test')
      })

      // 2 -----------------------------------------------------------------
      test(1, async () => {
        const aliceSignIn = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
        const bobSignIn = issued(await signInAs('BOB@example.test', BOB_PASSWORD))
        expect(aliceSignIn.accountId).toBe(alice.id)
        expect(await resolved(aliceSignIn)).toBe(alice.id)
        expect(await resolved(bobSignIn)).toBe(bob.id)

        // A wrong password, and another person's password, get the same answer.
        expect(await signInAs('alice@example.test', 'not her password')).toEqual({
          refused: 'invalid',
        })
        expect(await signInAs('alice@example.test', BOB_PASSWORD)).toEqual({ refused: 'invalid' })
        expect(await signInAs('nobody@example.test', ALICE_PASSWORD)).toEqual({
          refused: 'invalid',
        })
        // Two accounts have a password, so a sign-in without an email means nobody.
        expect(await core.signIn.prompt()).toBe('email-password')
        expect(
          await core.signIn.password(
            { password: ALICE_PASSWORD, device: { kind: 'browser' }, delivery: 'cookie' },
            https(),
          ),
        ).toEqual({ refused: 'invalid' })

        // A hash made earlier by the edition's own functions keeps working.
        const earlier = await runtime.hashPassword('a password from before')
        const erin = await core.accounts.create({
          name: 'Erin',
          email: 'erin@example.test',
          passwordHash: earlier,
        })
        await admit(erin)
        expect(((await opened.stored('account', 'password')) as string[]).includes(earlier)).toBe(
          true,
        )
        expect(await core.accounts.verifyPassword(erin.id, 'a password from before')).toBe(true)
        expect(await core.accounts.verifyPassword(erin.id, 'another password')).toBe(false)
        const erinSignIn = issued(await signInAs('erin@example.test', 'a password from before'))
        expect(await resolved(erinSignIn)).toBe(erin.id)

        // Sign-out ends the one device sign-in the request carries.
        const out = await core.signIn.signOut(requestOf(bobSignIn), https())
        expect(out.deviceSignInId).toBe(bobSignIn.deviceSignInId)
        expect(out.headers.getSetCookie().some((cookie) => /max-age=0/i.test(cookie))).toBe(true)
        expect(out.headers.getSetCookie().every((cookie) => !/;\s*domain=/i.test(cookie))).toBe(
          true,
        )
        expect(await resolved(bobSignIn)).toBe('unauthenticated')
        expect(await resolved(aliceSignIn)).toBe(alice.id)

        // Eight guesses spread over different sources cannot lock the account.
        for (let attempt = 0; attempt < 8; attempt++) {
          expect(await signInAs('bob@example.test', 'wrong')).toEqual({ refused: 'invalid' })
        }
        expect(issued(await signInAs('bob@example.test', BOB_PASSWORD)).accountId).toBe(bob.id)
        expect(issued(await signInAs('alice@example.test', ALICE_PASSWORD)).accountId).toBe(
          alice.id,
        )
      })

      if (edition === 'cloud') {
        for (const client of ['browser', 'native'] as const) {
          it(`eight failures do not block ${client} sign-in from another source`, async () => {
            const browser = (password: string, clientAddress: string) => {
              if (!core.libraryHandler) throw new Error('Missing cloud library routes')
              return core.libraryHandler(
                new Request('https://api.podium.test/platform/auth/sign-in/email', {
                  method: 'POST',
                  headers: {
                    origin: 'https://app.podium.test',
                    'content-type': 'application/json',
                  },
                  body: JSON.stringify({ email: 'BOB@example.test', password }),
                }),
                { scheme: 'https', sameMachine: false, clientAddress },
              )
            }
            const native = (password: string, clientAddress: string) =>
              core.signIn.password(
                {
                  email: 'bob@example.test',
                  password,
                  delivery: 'bearer',
                  device: { kind: 'phone' },
                },
                { scheme: 'https', sameMachine: false, clientAddress },
              )
            for (let n = 0; n < 8; n++) {
              const source = `198.51.100.${n + 1}`
              if (n % 2 === 0) expect((await browser('wrong', source)).status).toBe(401)
              else expect(await native('wrong', source)).toEqual({ refused: 'invalid' })
              if (n === 3) core = (await buildIdentity(runtime.config)).core
            }
            core = (await buildIdentity(runtime.config)).core
            const source = '2001:db8:1:3::1'
            if (client === 'browser') expect((await browser(BOB_PASSWORD, source)).status).toBe(200)
            else expect(issued(await native(BOB_PASSWORD, source)).accountId).toBe(bob.id)
          })
        }
        it('browser and core share the higher global backstop across addresses and core restarts', async () => {
          const browser = (email: string, password: string, form = false) => {
            if (!core.libraryHandler) throw new Error('Missing cloud library routes')
            return core.libraryHandler(
              new Request('https://api.podium.test/platform/auth/sign-in/email', {
                method: 'POST',
                headers: {
                  origin: 'https://app.podium.test',
                  'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
                },
                body: form
                  ? new URLSearchParams({ email, password })
                  : JSON.stringify({ email, password }),
              }),
              https(),
            )
          }
          const email = 'bob@example.test'
          // A good browser sign-in clears the previous failure.
          expect(await signInAs(email, 'wrong')).toEqual({ refused: 'invalid' })
          const signedIn = await browser(email, BOB_PASSWORD)
          expect(signedIn.status).toBe(200)
          expect(signedIn.headers.get('set-cookie')).toContain('session_token')

          for (let n = 0; n < 128; n++) {
            if (n === 4) core = (await buildIdentity(runtime.config)).core
            const form = n % 2 === 1
            const response = await browser(form ? email.toUpperCase() : email, 'wrong', form)
            expect(response.status).toBe(401)
          }
          core = (await buildIdentity(runtime.config)).core
          const locked = await browser(email, BOB_PASSWORD)
          expect(locked.status).toBe(429)
          expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0)
          expect(locked.headers.has('set-cookie')).toBe(false)
          expect(await signInAs(email, BOB_PASSWORD)).toMatchObject({ refused: 'throttled' })
          expect((await browser('alice@example.test', ALICE_PASSWORD)).status).toBe(200)
          ahead += 5 * 60_000
          expect((await browser(email, BOB_PASSWORD)).status).toBe(200)
        }, 60_000)

        const changePassword = (caller: IssuedSignIn, revokeOtherSessions: boolean) => {
          if (!core.libraryHandler) throw new Error('Missing cloud library routes')
          return core.libraryHandler(
            new Request('https://api.podium.test/platform/auth/change-password', {
              method: 'POST',
              headers: {
                cookie: cookiePair(caller),
                origin: 'https://app.podium.test',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                currentPassword: ALICE_PASSWORD,
                newPassword: 'alice replacement password',
                revokeOtherSessions,
              }),
            }),
            https(),
          )
        }

        it('a password change that ends the other sign-ins leaves the person signed in', async () => {
          const current = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
          const other = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
          const bobSignIn = issued(await signInAs('bob@example.test', BOB_PASSWORD))

          const changed = await changePassword(current, true)
          expect(changed.status).toBe(200)
          const cookie = changed.headers.getSetCookie().find((c) => c.includes('session_token'))
          expect(cookie === undefined).toBe(false)
          const renewed = await core.credentials.resolve(
            withCookie((cookie as string).split(';')[0] as string),
            https(),
          )
          expect(renewed).toMatchObject({ kind: 'device-sign-in', accountId: alice.id })
          expect(await resolved(current)).toBe('unauthenticated')
          expect(await resolved(other)).toBe('unauthenticated')
          expect(await resolved(bobSignIn)).toBe(bob.id)
          expect(await signInAs('alice@example.test', ALICE_PASSWORD)).toEqual({
            refused: 'invalid',
          })
          expect(
            issued(await signInAs('alice@example.test', 'alice replacement password')).accountId,
          ).toBe(alice.id)
        })

        for (const revokeOtherSessions of [true, false]) {
          it(`a password change whose own sign-in ended meanwhile changes nothing (others ${revokeOtherSessions ? 'ended' : 'kept'})`, async () => {
            const current = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
            const other = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
            // The library hashes the new password after it accepted the sign-in.
            const { password } = runtime.library
            const { hash } = password
            password.hash = async (value) => {
              await core.deviceSignIns.revoke(current.deviceSignInId, { byAccount: alice.id })
              return await hash(value)
            }
            try {
              expect((await changePassword(current, revokeOtherSessions)).status).toBe(401)
            } finally {
              password.hash = hash
            }
            expect(await resolved(current)).toBe('unauthenticated')
            expect(await resolved(other)).toBe(alice.id)
            expect(issued(await signInAs('alice@example.test', ALICE_PASSWORD)).accountId).toBe(
              alice.id,
            )
          })
        }

        it('a confirmed email change proves the new address, for the signed-in account only', async () => {
          const { libraryRoutes } = runtime.config
          if (!libraryRoutes) throw new Error('Missing cloud library routes')
          const changing = await buildIdentity({
            ...runtime.config,
            libraryRoutes: {
              ...libraryRoutes,
              extensions: [
                ...(libraryRoutes.extensions ?? []),
                {
                  id: 'change-email',
                  init: () => ({ options: { user: { changeEmail: { enabled: true } } } }),
                },
              ],
            },
          })
          const post = (path: string, body: object, caller: IssuedSignIn) => {
            if (!changing.core.libraryHandler) throw new Error('Missing cloud library routes')
            return changing.core.libraryHandler(
              new Request(`https://api.podium.test/platform/auth${path}`, {
                method: 'POST',
                headers: {
                  cookie: cookiePair(caller),
                  origin: 'https://app.podium.test',
                  'content-type': 'application/json',
                },
                body: JSON.stringify(body),
              }),
              https(),
            )
          }
          const carol = await core.accounts.create({
            name: 'Carol',
            email: 'carol@example.test',
            password: 'carol password 1',
          })
          const carolSignIn = issued(await signInAs('carol@example.test', 'carol password 1'))
          const bobSignIn = issued(await signInAs('bob@example.test', BOB_PASSWORD))
          expect(await core.accounts.isEmailVerified(carol.id)).toBe(false)
          const newEmail = 'carol-new@example.test'
          expect((await post('/change-email', { newEmail }, carolSignIn)).status).toBe(200)
          const link = /https?:\/\/\S+/.exec(
            mailbox.findLast((mail) => mail.to === newEmail)?.text ?? '',
          )?.[0]
          const token = new URLSearchParams(new URL(link as string).hash.slice(1)).get('token')

          expect((await post('/verify-email', { token }, bobSignIn)).ok).toBe(false)
          expect(await core.accounts.byEmail(newEmail)).toBe(undefined)
          expect((await post('/verify-email', { token }, carolSignIn)).status).toBe(200)
          expect((await core.accounts.byEmail(newEmail))?.id).toBe(carol.id)
          expect(await core.accounts.isEmailVerified(carol.id)).toBe(true)
          expect(await resolved(carolSignIn)).toBe(carol.id)
        })

        it('only the extension routes named in ownTransactions run outside the wrapping transaction', async () => {
          const { libraryRoutes } = runtime.config
          if (!libraryRoutes) throw new Error('Missing cloud library routes')
          const mounted = (ownTransactions?: string[]): ReturnType<typeof buildIdentity> =>
            buildIdentity({
              ...runtime.config,
              libraryRoutes: {
                ...libraryRoutes,
                extensions: [
                  {
                    id: 'suite-routes',
                    endpoints: {
                      named: createAuthEndpoint('/suite/named', { method: 'GET' }, async (ctx) =>
                        ctx.json({ wrapped: identity.runtime.inTransaction() }),
                      ),
                      other: createAuthEndpoint('/suite/other', { method: 'GET' }, async (ctx) =>
                        ctx.json({ wrapped: identity.runtime.inTransaction() }),
                      ),
                    },
                  },
                ],
                ...(ownTransactions ? { ownTransactions } : {}),
              },
            })
          let identity = await mounted()
          const wrapped = async (path: string) => {
            if (!identity.core.libraryHandler) throw new Error('Missing cloud library routes')
            const response = await identity.core.libraryHandler(
              new Request(`https://api.podium.test/platform/auth${path}`),
              https(),
            )
            return ((await response.json()) as { wrapped: boolean }).wrapped
          }
          expect(await wrapped('/suite/named')).toBe(true)

          identity = await mounted(['/suite/named'])
          expect(await wrapped('/suite/named')).toBe(false)
          expect(await wrapped('/suite/other')).toBe(true)

          // The library's own routes lock the account in that transaction, and a
          // misspelled path would silently stay wrapped. Neither may be named.
          for (const path of ['/change-password', '/suite/missing']) {
            const refusal = await mounted([path]).catch((error: Error) => error.message)
            expect(refusal).toBe(
              `identity: ownTransactions names ${path}, which no extension declares`,
            )
          }
        })

        // ---- the reserved domain is nobody's address ------------------------
        // Podium keeps `@no-email.invalid` for people without an address, so a
        // person must not get one onto an account by any route of the library.
        const RESERVED = [
          'nobody@no-email.invalid',
          'Nobody@No-Email.INVALID',
          ' nobody@no-email.invalid ',
          generatedIdentifier(),
        ]
        /** What the library says to something that is no address at all. */
        const NO_ADDRESS = 'not-an-address'

        /** A cloud core with changes of address on, and a route of an extension that makes an account. */
        const openRoutes = async () => {
          const { libraryRoutes } = runtime.config
          if (!libraryRoutes) throw new Error('Missing cloud library routes')
          const built = await buildIdentity({
            ...runtime.config,
            libraryRoutes: {
              ...libraryRoutes,
              extensions: [
                ...(libraryRoutes.extensions ?? []),
                {
                  id: 'change-email',
                  init: () => ({ options: { user: { changeEmail: { enabled: true } } } }),
                },
                {
                  id: 'suite-join',
                  endpoints: {
                    suiteJoin: createAuthEndpoint(
                      '/suite-join',
                      { method: 'POST' },
                      async (ctx) => {
                        const { email } = ctx.body as { email: string }
                        const user = await ctx.context.internalAdapter.createUser(
                          { name: 'Joiner', email, emailVerified: true },
                          { method: 'suite' },
                        )
                        return ctx.json({ made: Boolean(user) })
                      },
                    ),
                  },
                },
              ],
            },
          })
          const post = async (path: string, body: object, caller?: IssuedSignIn) => {
            if (!built.core.libraryHandler) throw new Error('Missing cloud library routes')
            const response = await built.core.libraryHandler(
              new Request(`https://api.podium.test/platform/auth${path}`, {
                method: 'POST',
                headers: {
                  ...(caller ? { cookie: cookiePair(caller) } : {}),
                  origin: 'https://app.podium.test',
                  'content-type': 'application/json',
                },
                body: JSON.stringify(body),
              }),
              https(),
            )
            return {
              status: response.status,
              headers: [...response.headers.entries()].filter(([name]) => name !== 'date'),
              body: await response.text(),
            }
          }
          return { ...built, post }
        }

        it('sign-up refuses the reserved domain like any invalid address', async () => {
          const { post } = await openRoutes()
          // One of them is taken: the answer must not say so.
          const dave = await core.accounts.create({ name: 'Dave' })
          const daveIdentifier = ((await opened.stored('user', 'email')) as string[]).find(
            isGeneratedIdentifier,
          ) as string
          expect(dave.email).toBe(null)
          const before = await opened.stored('user', 'email')
          const signUp = (email: string) =>
            post('/sign-up/email', { name: 'Mallory', email, password: 'mallory password 1' })
          const invalid = await signUp(NO_ADDRESS)
          expect(invalid.status).toBe(400)
          for (const email of [...RESERVED, daveIdentifier])
            expect(await signUp(email)).toEqual(invalid)
          expect(await opened.stored('user', 'email')).toEqual(before)
          expect(mailbox).toEqual([])
          // A real address that only looks similar is a person's own.
          expect((await signUp('nobody@no-email.example')).status).toBe(200)
        })

        it('a change of address refuses the reserved domain like any invalid address', async () => {
          const { post } = await openRoutes()
          await core.accounts.create({ name: 'Dave' })
          const before = (await opened.stored('user', 'email')) as string[]
          const daveIdentifier = before.find(isGeneratedIdentifier) as string
          const caller = issued(await signInAs('bob@example.test', BOB_PASSWORD))
          const change = (newEmail: string) => post('/change-email', { newEmail }, caller)
          const invalid = await change(NO_ADDRESS)
          expect(invalid.status).toBe(400)
          for (const email of [...RESERVED, daveIdentifier])
            expect(await change(email)).toEqual(invalid)
          expect(await opened.stored('user', 'email')).toEqual(before)
          expect(mailbox).toEqual([])
        })

        it('a change link for a reserved address changes nothing', async () => {
          const { post } = await openRoutes()
          const caller = issued(await signInAs('bob@example.test', BOB_PASSWORD))
          for (const updateTo of RESERVED) {
            const token = await createEmailVerificationToken(
              SECRET,
              'bob@example.test',
              updateTo,
              undefined,
              { requestType: 'change-email-verification', userId: bob.id },
            )
            const answer = await post('/verify-email', { token }, caller)
            expect(answer.status).toBe(400)
            expect(JSON.parse(answer.body)).toEqual({
              code: 'INVALID_EMAIL',
              message: 'Invalid email',
            })
          }
          expect((await core.accounts.get(bob.id))?.email).toBe('bob@example.test')
        })

        it('a provider profile with a reserved address signs nobody up', async () => {
          const { post, runtime: routes } = await openRoutes()
          const google = routes.library.socialProviders.find(({ id }) => id === 'google')
          if (!google) throw new Error('Missing the Google provider')
          // Google signed it, as far as the library knows: only the address is wrong.
          google.idToken = { verify: async () => true }
          await core.accounts.create({ name: 'Dave' })
          const before = (await opened.stored('user', 'email')) as string[]
          const methods = await opened.stored('account', 'id')
          const daveIdentifier = before.find(isGeneratedIdentifier) as string
          const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
          const signIn = (email: string, verified = true) => {
            const profile = {
              sub: `google-${email}`,
              name: 'Mallory',
              email,
              email_verified: verified,
            }
            const token = `${part({ alg: 'none' })}.${part(profile)}.`
            return post('/sign-in/social', { provider: 'google', idToken: { token } })
          }
          // The answer to an address the provider does not vouch for.
          const unproved = await signIn('mallory@example.test', false)
          expect(unproved.status).toBe(401)
          for (const email of [...RESERVED, daveIdentifier])
            expect(await signIn(email)).toEqual(unproved)
          expect(await opened.stored('user', 'email')).toEqual(before)
          expect(await opened.stored('account', 'id')).toEqual(methods)
          expect((await signIn('mallory@example.test')).status).toBe(200)
        })

        it('a route of an extension cannot make an account with a reserved address', async () => {
          const { post } = await openRoutes()
          const before = await opened.stored('user', 'email')
          for (const email of RESERVED) {
            const answer = await post('/suite-join', { email })
            expect(answer.status).toBe(400)
            expect(JSON.parse(answer.body)).toEqual({
              code: 'INVALID_EMAIL',
              message: 'Invalid email',
            })
          }
          expect(await opened.stored('user', 'email')).toEqual(before)
          expect((await post('/suite-join', { email: 'joiner@example.test' })).status).toBe(200)
        })
      }

      // ---- a guesser learns nothing about who has an account --------------
      // The same guesses at an address with an account and at one without get the
      // same answers, lock after the same number of failures and cost the same work.
      const KNOWN = 'bob@example.test'
      const UNKNOWN = 'nobody@example.test'

      /**
       * Guesses over one route, against a core whose clock stands still and which
       * counts password derivations. `quick` answers every check with "wrong"
       * without deriving anything, for the cases that need hundreds of guesses.
       */
      const guesser = async (route: 'browser' | 'core', quick = false) => {
        const stopped = clock()
        const { hash, verify } = runtime.config.passwordHashing ?? runtime.library.password
        let derivations = 0
        let verified = 0
        const guessed = await buildIdentity({
          ...runtime.config,
          now: () => stopped,
          passwordHashing: {
            ...runtime.config.passwordHashing,
            hash: async (password) => {
              derivations += 1
              return quick ? 'unused' : await hash(password)
            },
            verify: async (input) => {
              verified += 1
              // A check against something that is no hash ends at once: no work.
              if (runtime.isPasswordHash(input.hash)) derivations += 1
              return quick ? false : await verify(input)
            },
          },
        })
        return async (
          email: string | undefined,
          password: string,
          clientAddress: string | null,
        ) => {
          const facts: ConnectionFacts = { scheme: 'https', sameMachine: false, clientAddress }
          const before = { derivations, verified }
          const cost = () => ({
            work: derivations - before.derivations,
            verified: verified - before.verified,
          })
          if (route === 'core') {
            const answer = await guessed.core.signIn.password(
              {
                ...(email === undefined ? {} : { email }),
                password,
                device: { kind: 'browser' },
                delivery: 'cookie',
              },
              facts,
            )
            const outcome = !('refused' in answer)
              ? 'signed in'
              : answer.refused === 'throttled'
                ? `locked for ${answer.retryAfterSeconds} s`
                : answer.refused
            return { answer, outcome, ...cost() }
          }
          if (!guessed.core.libraryHandler) throw new Error('Missing cloud library routes')
          const response = await guessed.core.libraryHandler(
            new Request('https://api.podium.test/platform/auth/sign-in/email', {
              method: 'POST',
              headers: {
                origin: 'https://app.podium.test',
                'content-type': 'application/json',
              },
              body: JSON.stringify({ email, password }),
            }),
            facts,
          )
          const answer = {
            status: response.status,
            statusText: response.statusText,
            headers: [...response.headers.entries()].filter(([name]) => name !== 'date'),
            body: await response.text(),
          }
          const outcome =
            response.status === 401
              ? 'invalid'
              : response.status === 429
                ? `locked for ${response.headers.get('retry-after') ?? response.headers.get('x-retry-after')} s`
                : `status ${response.status}`
          return { answer, outcome, ...cost() }
        }
      }
      /**
       * Our budget locks for five minutes. The library's own limit, three sign-ins
       * per source in ten seconds, never asks for more than ten seconds, so this
       * outcome can only be ours.
       */
      const LOCKED = 'locked for 300 s'
      /** Empties the library's own limit for a source, as a pause between guesses would. */
      const restLibraryLimit = (clientAddress: string) =>
        runtime.library.adapter.deleteMany({
          model: 'rateLimit',
          where: [{ field: 'key', value: createRateLimitKey(clientAddress, '/sign-in/email') }],
        })

      const CAROL_PASSWORD = 'carol disabled member 1'
      /** Everybody a guesser can name who may not sign in: they must all look like a member. */
      const strangers = async (route: 'browser' | 'core') => {
        const emails: (string | undefined)[] = [UNKNOWN, 'someone@no-email.invalid']
        // No address at all, where several accounts have a password.
        if (route === 'core') emails.push(undefined)
        if (edition === 'self-hosted') {
          // An account whose membership is not active.
          const carol = await core.accounts.create({
            name: 'Carol',
            email: 'carol@example.test',
            password: CAROL_PASSWORD,
          })
          await admit(carol)
          const member = (await workspace.memberships.list()).find(
            (row) => row.account?.id === carol.id,
          )
          await workspace.memberships.disable({
            actor: { system: 'host' },
            memberId: member?.memberId as string,
          })
          emails.push('carol@example.test')
        }
        return emails
      }
      /** Runs `fn` with the library's limiter, which reads `Date.now`, at one instant. */
      const atOneInstant = async (fn: () => Promise<void>) => {
        const real = Date.now
        const instant = real()
        Date.now = () => instant
        try {
          await fn()
        } finally {
          Date.now = real
        }
      }

      for (const route of edition === 'cloud'
        ? (['browser', 'core'] as const)
        : ['core' as const]) {
        it(`${route}: one source locks an address without an account exactly like one with an account`, async () => {
          const guess = await guesser(route)
          const guesses = async (email: string, clientAddress: string) => {
            const made = []
            for (const password of [...Array<string>(9).fill('wrong'), BOB_PASSWORD]) {
              await restLibraryLimit(clientAddress)
              made.push(await guess(email, password, clientAddress))
            }
            made.push(await guess(email, 'wrong', '198.51.100.9'))
            return made
          }
          const known = await guesses(KNOWN, '198.51.100.7')
          const unknown = await guesses(UNKNOWN, '198.51.100.8')
          // Eight failures lock it, for the right password too, and for this source only.
          const expected = [...Array<string>(8).fill('invalid'), LOCKED, LOCKED, 'invalid']
          expect(known.map((made) => made.outcome)).toEqual(expected)
          expect(unknown.map((made) => made.outcome)).toEqual(expected)
          // The whole answers: status, headers and body, before and during the lock.
          expect(unknown.map((made) => made.answer)).toEqual(known.map((made) => made.answer))
          // A locked address is refused before any password work.
          for (const made of [known[8], known[9], unknown[8], unknown[9]])
            expect(made?.work).toBe(0)
        }, 20_000)

        it(`${route}: failures across sources lock an address without an account exactly like one with an account`, async () => {
          const guess = await guesser(route, true)
          const guesses = async (email: string) => {
            const made = []
            for (let n = 0; n < 129; n++)
              made.push(await guess(email, 'wrong', https().clientAddress as string))
            return made
          }
          const known = await guesses(KNOWN)
          const unknown = await guesses(UNKNOWN)
          const expected = [...Array<string>(128).fill('invalid'), LOCKED]
          expect(known.map((made) => made.outcome)).toEqual(expected)
          expect(unknown.map((made) => made.outcome)).toEqual(expected)
          expect(unknown.map((made) => made.answer)).toEqual(known.map((made) => made.answer))
          // The failures were charged to that address alone, not to every unknown one.
          const other = await guess('other@example.test', 'wrong', https().clientAddress as string)
          expect(other.outcome).toBe('invalid')
        }, 30_000)

        it(`${route}: quick guesses from one source are answered alike for a member and anybody else`, async () => {
          const emails = await strangers(route)
          await atOneInstant(async () => {
            const guess = await guesser(route)
            const burst = async (email: string | undefined) => {
              const clientAddress = https().clientAddress as string
              const made = []
              for (const guesses of [6, 6, 3]) {
                await restLibraryLimit(clientAddress)
                for (let n = 0; n < guesses; n++)
                  made.push(await guess(email, 'wrong', clientAddress))
              }
              return made
            }
            const member = await burst(KNOWN)
            // The library lets three through and stops the rest for ten seconds. Those
            // it stopped are no failures, so our lock comes after eight that it let through.
            const quick = [
              ...Array<string>(3).fill('invalid'),
              ...Array<string>(3).fill('locked for 10 s'),
            ]
            expect(member.map((made) => made.outcome)).toEqual([
              ...quick,
              ...quick,
              'invalid',
              'invalid',
              LOCKED,
            ])
            // One derivation for a guess that gets past the limits, none for the others.
            expect(member.map((made) => made.work)).toEqual(
              member.map((made) => (made.outcome === 'invalid' ? 1 : 0)),
            )
            for (const email of emails) {
              const made = await burst(email)
              expect([email, ...made.map(({ answer, work }) => ({ answer, work }))]).toEqual([
                email,
                ...member.map(({ answer, work }) => ({ answer, work })),
              ])
            }
          })
        }, 30_000)

        it(`${route}: the addresses of one IPv6 /64 are one source, and a mapped IPv4 address is its IPv4`, async () => {
          const guess = await guesser(route, true)
          const outcomeFrom = async (clientAddress: string) =>
            (await guess(KNOWN, 'wrong', clientAddress)).outcome
          // The library's own short limit.
          await atOneInstant(async () => {
            for (const same of [
              ['2001:db8:1:2::1', '2001:db8:1:2::2', '2001:db8:1:2:a::3', '2001:db8:1:2:b::4'],
              ['198.51.100.31', '::ffff:198.51.100.31', '::ffff:c633:641f', '198.51.100.31'],
            ]) {
              const outcomes = []
              for (const address of same) outcomes.push(await outcomeFrom(address))
              expect(outcomes).toEqual(['invalid', 'invalid', 'invalid', 'locked for 10 s'])
            }
            expect(await outcomeFrom('2001:db8:1:3::1')).toBe('invalid')
            expect(await outcomeFrom('198.51.100.32')).toBe('invalid')
          })
          // Our budget: three failures each so far, the lock comes after eight.
          for (const [stored, addressOf] of [
            [
              '2001:0db8:0001:0002:0000:0000:0000:0000',
              (n: number) => `2001:db8:1:2:${(n + 1).toString(16)}::1`,
            ],
            [
              '198.51.100.31',
              (n: number) => (n % 2 === 0 ? '::ffff:198.51.100.31' : '198.51.100.31'),
            ],
          ] as const) {
            const outcomes = []
            for (let n = 0; n < 6; n++) {
              await restLibraryLimit(stored)
              outcomes.push(await outcomeFrom(addressOf(n)))
            }
            expect(outcomes).toEqual([...Array<string>(5).fill('invalid'), LOCKED])
          }
          expect(await outcomeFrom('2001:db8:1:3::1')).toBe('invalid')
          expect(await outcomeFrom('198.51.100.32')).toBe('invalid')
        }, 20_000)

        if (edition === 'cloud') {
          it(`${route}: callers without a client address share one budget`, async () => {
            const guess = await guesser(route, true)
            const outcomes = []
            for (let n = 0; n < 31; n++)
              outcomes.push((await guess(`guess-${n}@example.test`, 'wrong', null)).outcome)
            expect(outcomes).toEqual([...Array<string>(30).fill('invalid'), LOCKED])
            // A caller with an address is not refused for them.
            const known = await guess(KNOWN, 'wrong', https().clientAddress as string)
            expect(known.outcome).toBe('invalid')
          }, 20_000)
        } else {
          it(`${route}: without a client address the library limits nobody`, async () => {
            const emails = await strangers(route)
            const guess = await guesser(route, true)
            for (const email of [KNOWN, ...emails]) {
              const outcomes = []
              for (let n = 0; n < 10; n++)
                outcomes.push((await guess(email, 'wrong', null)).outcome)
              expect([email, ...outcomes]).toEqual([email, ...Array<string>(10).fill('invalid')])
            }
          }, 20_000)
        }

        it(`${route}: a wrong guess costs one password derivation, with an account or without`, async () => {
          const guess = await guesser(route)
          // For an address without an account the library hashes the password instead
          // of verifying it: the same one derivation.
          for (const email of [KNOWN, UNKNOWN, KNOWN, UNKNOWN]) {
            const made = await guess(email, 'wrong', https().clientAddress as string)
            expect([email, made.outcome, made.work]).toEqual([email, 'invalid', 1])
          }
        }, 20_000)
      }

      it('a guess that may not sign in reaches no account, not even with its right password', async () => {
        // No operation gives the stand-in address to an account.
        expect(isGeneratedIdentifier(STAND_IN_EMAIL)).toBe(false)
        for (const take of [
          () => core.accounts.create({ name: 'Eve', email: STAND_IN_EMAIL }),
          () => core.accounts.setEmail(bob.id, STAND_IN_EMAIL),
          () =>
            workspace.memberships.invite({
              actor: { system: 'host' },
              role: 'member',
              email: STAND_IN_EMAIL,
            }),
        ])
          expect(await refusedWith(take)).toBe('email-invalid')

        const guess = await guesser('core')
        const signIns = async () => (await opened.stored('session', 'id')).length
        const before = await signIns()
        if (edition === 'self-hosted') {
          // A disabled member's right password is not even looked at.
          await strangers('core')
          const made = await guess(
            'carol@example.test',
            CAROL_PASSWORD,
            https().clientAddress as string,
          )
          expect([made.outcome, made.work, made.verified]).toEqual(['invalid', 1, 0])
        }
        // Even an account that got the address some other way cannot be signed in to.
        const eve = await runtime.library.internalAdapter.createUser(
          { name: 'Eve', email: STAND_IN_EMAIL, emailVerified: true },
          { method: 'admin' },
        )
        await core.accounts.setPassword(eve.id, 'eve password 1')
        for (const email of [STAND_IN_EMAIL, 'someone@no-email.invalid', undefined]) {
          const made = await guess(email, 'eve password 1', https().clientAddress as string)
          expect([email, made.outcome]).toEqual([email, 'invalid'])
        }
        expect(await signIns()).toBe(before)
      }, 20_000)

      it('a library transaction that fails runs none of its after hooks', async () => {
        const seen: string[] = []
        runtime.accountChanged.push(async (accountId) => {
          seen.push(accountId)
        })
        const rename = (name: string, fail: boolean) =>
          runWithTransaction(runtime.library.adapter, async () => {
            await runtime.library.internalAdapter.updateUser(alice.id, { name })
            if (fail) throw new Error('roll back')
          })
        const failure = await rename('Not Alice', true).catch((error: Error) => error.message)
        expect(failure).toBe('roll back')
        expect((await core.accounts.byEmail('alice@example.test'))?.name).toBe('Alice')
        expect(seen).toEqual([])
        await rename('Alice Renamed', false)
        expect((await core.accounts.byEmail('alice@example.test'))?.name).toBe('Alice Renamed')
        expect(seen).toEqual([alice.id])
      })

      // 3 -----------------------------------------------------------------
      test(2, async () => {
        const signIn = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
        const token = rawToken(signIn)
        const stored = (await opened.stored('session', 'token')) as string[]
        expect(stored.length).toBe(1)
        expect(stored[0] === token).toBe(false)
        expect(stored[0]).toBe(storedTokenForm(token))

        const name = cookiePair(signIn).split('=')[0] as string
        const attempts: Request[] = [
          // What a copy of the database holds, as it is.
          withCookie(`${name}=${stored[0]}`),
          withBearer(stored[0] as string),
          // The same, signed by someone who also holds the signing secret.
          withCookie(`${name}=${encodeURIComponent(signToken(stored[0] as string, SECRET))}`),
          withBearer(signToken(stored[0] as string, SECRET)),
          // The real token without its signature.
          withCookie(`${name}=${token}`),
          withBearer(token),
          // The real token signed with another secret.
          withBearer(signToken(token, 'another-secret-another-secret-another-000')),
        ]
        for (const request of attempts) {
          expect((await core.credentials.resolve(request, https())).kind).toBe('unauthenticated')
        }
        // The signed token itself still opens Alice's account.
        expect(await resolved(signIn)).toBe(alice.id)
        // A sign-in made without the library's handler is stored hashed as well.
        const direct = await core.deviceSignIns.create(
          bob.id,
          { kind: 'desktop' },
          'bearer',
          https(),
        )
        const all = (await opened.stored('session', 'token')) as string[]
        expect(all.includes(storedTokenForm(rawToken(direct)))).toBe(true)
        expect(all.includes(rawToken(direct))).toBe(false)
      })

      // 4 -----------------------------------------------------------------
      test(3, async () => {
        const byCookie = issued(await signInAs('alice@example.test', ALICE_PASSWORD, 'cookie'))
        const byBearer = issued(await signInAs('alice@example.test', ALICE_PASSWORD, 'bearer'))
        expect(byBearer.headers.getSetCookie().length).toBe(0)
        expect(byCookie.bearer).toBe(null)
        expect(byCookie.deviceSignInId === byBearer.deviceSignInId).toBe(false)

        const first = await core.credentials.resolve(requestOf(byCookie), https())
        const second = await core.credentials.resolve(requestOf(byBearer), https())
        expect(first.kind).toBe('device-sign-in')
        expect(second.kind).toBe('device-sign-in')
        if (first.kind !== 'device-sign-in' || second.kind !== 'device-sign-in') return
        expect(first.accountId).toBe(alice.id)
        expect(second.accountId).toBe(alice.id)
        expect(first.deviceSignIn.id).toBe(byCookie.deviceSignInId)
        expect(second.deviceSignIn.id).toBe(byBearer.deviceSignInId)
        expect(first.deviceSignIn.kind).toBe('browser')
        expect(second.deviceSignIn.kind).toBe('phone')
        expect(first.renewDue).toBe(false)

        // Resolving is one statement. (The first resolution above also wrote
        // "last seen", which happens at most once per five minutes.)
        for (const signIn of [byCookie, byBearer]) {
          const before = opened.statements()
          await core.credentials.resolve(requestOf(signIn), https())
          expect(opened.statements() - before).toBe(1)
        }
        // A request that carries both uses the bearer.
        const both = new Request('https://unused.invalid/', {
          headers: {
            cookie: cookiePair(byCookie),
            authorization: `Bearer ${byBearer.bearer}`,
          },
        })
        const chosen = await core.credentials.resolve(both, https())
        expect(chosen.kind === 'device-sign-in' && chosen.deviceSignIn.id).toBe(
          byBearer.deviceSignInId,
        )
        // A bearer that is malformed, unsigned or unknown is never rescued by
        // a valid cookie beside it: the request named its credential.
        for (const bad of ['garbage', rawToken(byBearer), `${rawToken(byBearer)}.AAAA`]) {
          const rescued = await core.credentials.resolve(
            new Request('https://unused.invalid/', {
              headers: { cookie: cookiePair(byCookie), authorization: `Bearer ${bad}` },
            }),
            https(),
          )
          expect(rescued.kind === 'device-sign-in').toBe(false)
        }
        // No credential at all.
        expect(
          (await core.credentials.resolve(new Request('https://unused.invalid/'), https())).kind,
        ).toBe('unauthenticated')
        // Bob's own sign-in resolves to Bob.
        expect(await resolved(issued(await signInAs('bob@example.test', BOB_PASSWORD)))).toBe(
          bob.id,
        )
      })

      it('duplicate session cookies cannot select an account', async () => {
        const victim = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
        const attacker = issued(await signInAs('bob@example.test', BOB_PASSWORD))
        const victimCookie = cookiePair(victim)
        const attackerCookie = cookiePair(attacker)
        const name = victimCookie.slice(0, victimCookie.indexOf('='))
        // A longer-path cookie planted by a sibling host precedes the real one.
        // Neither the order nor a repeated, empty or invalid value disambiguates it.
        for (const cookie of [
          `${attackerCookie}; ${victimCookie}`,
          `${victimCookie}; ${attackerCookie}`,
          `${victimCookie}; ${victimCookie}`,
          `${name}=; ${victimCookie}`,
          `${victimCookie}; ${name}=invalid`,
        ]) {
          const before = opened.statements()
          const request = new Request('https://api.podium.test/trpc/example', {
            headers: { cookie },
          })
          expect(await core.credentials.resolve(request, https())).toEqual({
            kind: 'unauthenticated',
          })
          expect(opened.statements() - before).toBe(0)
        }
        expect(await resolved(victim)).toBe(alice.id)
        expect(await resolved(attacker)).toBe(bob.id)
        // Repeated unrelated cookies do not make the session ambiguous.
        expect(
          (
            await core.credentials.resolve(
              withCookie(`preference=one; ${victimCookie}; preference=two`),
              https(),
            )
          ).kind,
        ).toBe('device-sign-in')

        if (edition === 'cloud') {
          const legacy = `__Secure-podium.session_token=${encodeURIComponent(signedValue(attacker))}`
          expect(await core.credentials.resolve(withCookie(legacy), https())).toEqual({
            kind: 'unauthenticated',
          })
          const current = await core.credentials.resolve(
            withCookie(`${legacy}; ${victimCookie}`),
            https(),
          )
          expect(current.kind === 'device-sign-in' && current.accountId).toBe(alice.id)
        }

        // Explicit bearer credentials still take precedence over cookie credentials.
        const bearer = issued(await signInAs('alice@example.test', ALICE_PASSWORD, 'bearer'))
        const chosen = await core.credentials.resolve(
          new Request('https://api.podium.test/trpc/example', {
            headers: {
              cookie: `${attackerCookie}; ${victimCookie}`,
              authorization: `Bearer ${bearer.bearer}`,
            },
          }),
          https(),
        )
        expect(chosen.kind === 'device-sign-in' && chosen.accountId).toBe(alice.id)
      })

      // 5 -----------------------------------------------------------------
      test(4, async () => {
        const tenDays = new Date(Date.now() + 10 * DAY)
        // Twenty days into its thirty: last renewed long ago.
        const sliding = await core.deviceSignIns.create(
          alice.id,
          { kind: 'browser' },
          'cookie',
          https(),
          {
            expiresAt: tenDays,
            fixed: false,
          },
        )
        const fixed = await core.deviceSignIns.create(bob.id, { kind: 'host' }, 'cookie', https(), {
          expiresAt: tenDays,
          fixed: true,
        })
        const due = await core.credentials.resolve(requestOf(sliding), https())
        expect(due.kind === 'device-sign-in' && due.renewDue).toBe(true)
        const notDue = await core.credentials.resolve(requestOf(fixed), https())
        expect(notDue.kind === 'device-sign-in' && notDue.renewDue).toBe(false)

        const renewed = await core.credentials.renew(requestOf(sliding), https())
        const cookie = renewed.getSetCookie().find((c) => c.includes('session_token'))
        expect(cookie === undefined).toBe(false)
        expect(/;\s*domain=/i.test(cookie as string)).toBe(false)
        const value = decodeURIComponent(
          ((cookie as string).split(';')[0] as string).split('=')[1] as string,
        )
        // The same token, and still only its hash in the table.
        expect(value.slice(0, value.lastIndexOf('.'))).toBe(rawToken(sliding))
        expect(((await opened.stored('session', 'token')) as string[]).sort()).toEqual(
          [storedTokenForm(rawToken(sliding)), storedTokenForm(rawToken(fixed))].sort(),
        )
        const [aliceSignIn] = await core.deviceSignIns.listForAccount(alice.id)
        expect((aliceSignIn?.expiresAt.getTime() ?? 0) > Date.now() + 29 * DAY).toBe(true)
        const after = await core.credentials.resolve(requestOf(sliding), https())
        expect(after.kind === 'device-sign-in' && after.renewDue).toBe(false)

        // A fixed expiry is never renewed, however it is asked.
        expect(
          (await core.credentials.renew(requestOf(fixed), https())).getSetCookie().length,
        ).toBe(0)
        const [bobSignIn] = await core.deviceSignIns.listForAccount(bob.id)
        expect(bobSignIn?.expiresAt.getTime()).toBe(tenDays.getTime())
        // A sign-in past its expiry resolves to nobody.
        const past = await core.deviceSignIns.create(
          bob.id,
          { kind: 'browser' },
          'cookie',
          https(),
          {
            expiresAt: new Date(Date.now() - 1000),
            fixed: true,
          },
        )
        expect(await resolved(past)).toBe('unauthenticated')
      })

      // 6 -----------------------------------------------------------------
      test(5, async () => {
        const laptop = await core.deviceSignIns.create(
          alice.id,
          { kind: 'browser', name: 'Firefox on Linux', platform: 'linux' },
          'cookie',
          https(),
        )
        const phone = await core.deviceSignIns.create(
          alice.id,
          { kind: 'phone', name: "Alice's Pixel", deviceId: 'pixel-1', platform: 'android' },
          'bearer',
          https(),
        )
        const bobs = await core.deviceSignIns.create(bob.id, { kind: 'desktop' }, 'cookie', https())

        const list = await core.deviceSignIns.listForAccount(alice.id, laptop.deviceSignInId)
        expect(list.map((entry) => entry.id).sort()).toEqual(
          [laptop.deviceSignInId, phone.deviceSignInId].sort(),
        )
        const listedPhone = list.find((entry) => entry.id === phone.deviceSignInId)
        expect(listedPhone?.kind).toBe('phone')
        expect(listedPhone?.deviceName).toBe("Alice's Pixel")
        expect(listedPhone?.platform).toBe('android')
        expect(listedPhone?.current).toBe(false)
        expect(list.find((entry) => entry.id === laptop.deviceSignInId)?.current).toBe(true)
        // No token and no hash leaves the list.
        const shown = JSON.stringify(list)
        for (const signIn of [laptop, phone]) {
          expect(shown.includes(rawToken(signIn))).toBe(false)
          expect(shown.includes(storedTokenForm(rawToken(signIn)))).toBe(false)
        }

        // Bob cannot end Alice's sign-in through the guarded form.
        expect(
          await core.deviceSignIns.revoke(phone.deviceSignInId, { byAccount: bob.id }),
        ).toEqual({
          revoked: false,
          accountId: null,
        })
        expect(await resolved(phone)).toBe(alice.id)
        // Alice ends her phone; her laptop and Bob's device stay signed in.
        expect(
          await core.deviceSignIns.revoke(phone.deviceSignInId, { byAccount: alice.id }),
        ).toEqual({
          revoked: true,
          accountId: alice.id,
        })
        expect(await resolved(phone)).toBe('unauthenticated')
        expect(await resolved(laptop)).toBe(alice.id)
        expect(await resolved(bobs)).toBe(bob.id)
        expect((await core.deviceSignIns.revoke(phone.deviceSignInId)).revoked).toBe(false)

        // The same phone signing in again replaces its earlier sign-in.
        const again = await core.deviceSignIns.create(
          alice.id,
          { kind: 'phone', deviceId: 'pixel-2' },
          'bearer',
          https(),
        )
        const replaced = await core.deviceSignIns.create(
          alice.id,
          { kind: 'phone', deviceId: 'pixel-2' },
          'bearer',
          https(),
        )
        expect(await resolved(again)).toBe('unauthenticated')
        expect(await resolved(replaced)).toBe(alice.id)

        // Everything of Alice but the laptop ends; Bob is untouched.
        const ended = await core.deviceSignIns.revokeAllForAccount(alice.id, laptop.deviceSignInId)
        expect(ended).toEqual([replaced.deviceSignInId])
        expect(await resolved(laptop)).toBe(alice.id)
        expect(await resolved(bobs)).toBe(bob.id)
        expect((await core.deviceSignIns.revokeAllForAccount(alice.id)).length).toBe(1)
        expect(await resolved(laptop)).toBe('unauthenticated')
      })

      // 7 -----------------------------------------------------------------
      test(6, async () => {
        // Carol has no login method at all.
        const carol = await core.accounts.create({
          name: 'Carol',
          ...(edition === 'cloud' ? { email: 'carol@example.test' } : {}),
        })
        await admit(carol)
        expect(await core.accounts.hasPassword(carol.id)).toBe(false)
        const first = await core.codes.issue({
          purpose: 'transfer-claim',
          accountId: carol.id,
          createdBy: 'host',
        })
        // Only the hash of a code is stored.
        const hashes = (await opened.stored('oneTimeCode', 'code_hash')) as string[]
        expect(hashes).toEqual([sha256Hex(first.code)])
        // Before it is redeemed no device sign-in exists for it.
        expect((await core.deviceSignIns.listForAccount(carol.id)).length).toBe(0)

        const signIn = issued(
          await core.codes.redeem({ code: first.code }, { kind: 'browser' }, 'cookie', https()),
        )
        expect(await resolved(signIn)).toBe(carol.id)
        expect((await opened.stored('oneTimeCode', 'id')).length).toBe(0)
        expect((await opened.stored('account', 'id')).length).toBe(2) // Alice's and Bob's passwords only
        // It works once.
        expect(
          await core.codes.redeem({ code: first.code }, { kind: 'browser' }, 'cookie', https()),
        ).toBe(undefined)
        expect(
          await core.codes.redeem({ code: 'no such code' }, { kind: 'browser' }, 'cookie', https()),
        ).toBe(undefined)

        // It expires: ten minutes for this purpose.
        const stale = await core.codes.issue({
          purpose: 'transfer-claim',
          accountId: carol.id,
          createdBy: 'host',
        })
        ahead = 11 * 60_000
        expect(
          await core.codes.redeem({ code: stale.code }, { kind: 'browser' }, 'cookie', https()),
        ).toBe(undefined)
        // The sweep deletes what expired.
        expect((await opened.stored('oneTimeCode', 'id')).length).toBe(1)
        await core.sweep()
        expect((await opened.stored('oneTimeCode', 'id')).length).toBe(0)
        ahead = 0

        const cancelled = await core.codes.issue({
          purpose: 'transfer-claim',
          accountId: carol.id,
          createdBy: 'host',
        })
        await core.codes.discardTransferClaim(cancelled.id)
        expect(
          await core.codes.redeem(
            { code: cancelled.code, purpose: 'transfer-claim' },
            { kind: 'browser' },
            'cookie',
            https(),
          ),
        ).toBe(undefined)

        // Two redemptions at the same moment yield one sign-in.
        const raced = await core.codes.issue({
          purpose: 'transfer-claim',
          accountId: bob.id,
          createdBy: 'host',
        })
        const outcomes = await Promise.all([
          core.codes.redeem({ code: raced.code }, { kind: 'desktop' }, 'cookie', https()),
          core.codes.redeem({ code: raced.code }, { kind: 'desktop' }, 'cookie', https()),
        ])
        expect(outcomes.filter((outcome) => outcome !== undefined).length).toBe(1)
        expect((await core.deviceSignIns.listForAccount(bob.id)).length).toBe(1)

        // A host session keeps the lifetime the operator chose and is never renewed.
        const host = await core.codes.issue({
          purpose: 'host-sign-in',
          accountId: alice.id,
          createdBy: 'host',
          signInLife: { ttlMs: 60 * 60_000, fixed: true },
        })
        const hostSignIn = issued(
          await core.codes.redeem({ code: host.code }, { kind: 'browser' }, 'bearer', https()),
        )
        const [listed] = await core.deviceSignIns.listForAccount(alice.id)
        expect(listed?.kind).toBe('host')
        expect((await opened.stored('oneTimeCode', 'id')).length).toBe(0)
        expect(Math.abs(hostSignIn.expiresAt.getTime() - (Date.now() + 60 * 60_000)) < 60_000).toBe(
          true,
        )
        const resolution = await core.credentials.resolve(requestOf(hostSignIn), https())
        expect(resolution.kind === 'device-sign-in' && resolution.renewDue).toBe(false)
      })

      // 8 -----------------------------------------------------------------
      test(7, async () => {
        const pairingCodes = core.codes.forWorkspace('ws_pairing')
        const otherWorkspace = core.codes.forWorkspace('ws_other_pairing')
        const aliceDevice = await core.deviceSignIns.create(
          alice.id,
          { kind: 'browser' },
          'cookie',
          https(),
        )
        const bobDevice = await core.deviceSignIns.create(
          bob.id,
          { kind: 'browser' },
          'cookie',
          https(),
        )
        const asAlice = { accountId: alice.id, signInId: aliceDevice.deviceSignInId }
        const asBob = { accountId: bob.id, signInId: bobDevice.deviceSignInId }
        const verifier = randomBytes(32).toString('base64url')
        const challenge = sha256Hex(verifier)
        const pairing = await pairingCodes.issue({
          purpose: 'pair-device',
          accountId: alice.id,
          createdBy: alice.id,
        })
        expect(await pairingCodes.status(pairing.id, alice.id)).toEqual({
          state: 'pending',
          expiresAt: pairing.expiresAt,
        })
        // Another account learns nothing about the attempt.
        expect(await pairingCodes.status(pairing.id, bob.id)).toEqual({ state: 'expired' })

        const phone = {
          kind: 'phone' as const,
          name: 'Pixel',
          deviceId: 'pixel',
          platform: 'android',
        }
        // The same account cannot move an attempt to a different workspace, and a refused
        // cross-use cannot consume or approve the original attempt.
        expect(
          await otherWorkspace.claim({
            code: pairing.code,
            challenge,
            device: phone,
            delivery: 'bearer',
          }),
        ).toBe(undefined)
        expect(await otherWorkspace.status(pairing.id, alice.id)).toEqual({ state: 'expired' })
        expect(await otherWorkspace.decide(pairing.id, asAlice, 'approved')).toBe(false)
        const claim = await pairingCodes.claim({
          code: pairing.code,
          challenge,
          device: phone,
          delivery: 'bearer',
        })
        expect(claim === undefined).toBe(false)
        if (!claim) return
        expect(
          await otherWorkspace.redeem(
            { claimId: claim.claimId, verifier },
            phone,
            'bearer',
            https(),
          ),
        ).toBe(undefined)
        expect(claim.phrase.length).toBe(3)
        // A claimed code no longer works as a code, and cannot be claimed twice.
        expect(await pairingCodes.redeem({ code: pairing.code }, phone, 'bearer', https())).toBe(
          undefined,
        )
        expect(
          await pairingCodes.claim({
            code: pairing.code,
            challenge,
            device: phone,
            delivery: 'bearer',
          }),
        ).toBe(undefined)
        const waiting = await pairingCodes.status(pairing.id, alice.id)
        expect(waiting.state).toBe('claimed')
        expect(waiting.state === 'claimed' && waiting.phrase).toEqual(claim.phrase)
        expect(waiting.state === 'claimed' && waiting.device.name).toBe('Pixel')

        // Until the signed-in device approves, the claim is pending, even with the right verifier.
        expect(
          await pairingCodes.redeem({ claimId: claim.claimId, verifier }, phone, 'bearer', https()),
        ).toBe('pending')
        // Bob cannot approve Alice's attempt.
        expect(await pairingCodes.decide(pairing.id, asBob, 'approved')).toBe(false)
        expect(await pairingCodes.decide(pairing.id, asAlice, 'approved')).toBe(true)
        expect(
          await otherWorkspace.redeem(
            { claimId: claim.claimId, verifier },
            phone,
            'bearer',
            https(),
          ),
        ).toBe(undefined)

        // A wrong verifier is refused and consumes nothing.
        expect(
          await pairingCodes.redeem(
            { claimId: claim.claimId, verifier: 'wrong' },
            phone,
            'bearer',
            https(),
          ),
        ).toBe(undefined)

        // Rows issued without a workspace are refused throughout the ceremony, including an
        // already claimed and approved row. There is no unscoped fallback.
        const unscoped = randomBytes(32).toString('base64url')
        const unscopedId = randomBytes(16).toString('base64url')
        await saveCode(runtime, {
          id: unscopedId,
          purpose: 'pair-device',
          accountId: alice.id,
          codeHash: sha256Hex(unscoped),
          receiverChallenge: null,
          device: null,
          createdBy: alice.id,
          now: runtime.now(),
          expiresAt: new Date(runtime.now().getTime() + 60_000),
        })
        expect(
          await pairingCodes.claim({
            code: unscoped,
            challenge,
            device: phone,
            delivery: 'bearer',
          }),
        ).toBe(undefined)
        const unscopedClaim = randomBytes(16).toString('base64url')
        await claimPairingCode(runtime.db()).run({
          codeHash: sha256Hex(unscoped),
          now: runtime.now(),
          claimId: unscopedClaim,
          challenge,
          device: JSON.stringify({
            device: phone,
            delivery: 'bearer',
            phrase: ['one', 'two', 'three'],
          }),
        })
        expect(await pairingCodes.status(unscopedId, alice.id)).toEqual({ state: 'expired' })
        expect(await pairingCodes.decide(unscopedId, asAlice, 'approved')).toBe(false)
        await decideCode(runtime.db()).run({
          id: unscopedId,
          accountId: alice.id,
          decision: 'approved',
          now: runtime.now(),
          sourceSignInId: aliceDevice.deviceSignInId,
        })
        expect(
          await pairingCodes.redeem({ claimId: unscopedClaim, verifier }, phone, 'bearer', https()),
        ).toBe(undefined)
        const paired = issued(
          await pairingCodes.redeem({ claimId: claim.claimId, verifier }, phone, 'bearer', https()),
        )
        expect(await resolved(paired)).toBe(alice.id)
        expect(
          (await core.deviceSignIns.listForAccount(alice.id)).find(
            (entry) => entry.kind === 'phone',
          )?.deviceName,
        ).toBe('Pixel')
        expect(await pairingCodes.status(pairing.id, alice.id)).toEqual({ state: 'completed' })
        expect(await resolved(aliceDevice)).toBe(alice.id)

        // The fifth wrong verifier denies the attempt, also for the right one.
        const second = await pairingCodes.issue({
          purpose: 'pair-device',
          accountId: bob.id,
          createdBy: bob.id,
        })
        const secondClaim = await pairingCodes.claim({
          code: second.code,
          challenge,
          device: phone,
          delivery: 'bearer',
        })
        if (!secondClaim) return expect(secondClaim === undefined).toBe(false)
        expect(await pairingCodes.decide(second.id, asBob, 'approved')).toBe(true)
        for (let attempt = 0; attempt < 5; attempt++) {
          expect(
            await pairingCodes.redeem(
              { claimId: secondClaim.claimId, verifier: `wrong-${attempt}` },
              phone,
              'bearer',
              https(),
            ),
          ).toBe(undefined)
        }
        expect(
          await pairingCodes.redeem(
            { claimId: secondClaim.claimId, verifier },
            phone,
            'bearer',
            https(),
          ),
        ).toBe(undefined)
        expect(await pairingCodes.status(second.id, bob.id)).toEqual({ state: 'denied' })
        expect(
          (await core.deviceSignIns.listForAccount(bob.id)).filter(
            (entry) => entry.kind === 'phone',
          ),
        ).toEqual([])

        // A denied attempt cannot be redeemed.
        const third = await pairingCodes.issue({
          purpose: 'pair-device',
          accountId: bob.id,
          createdBy: bob.id,
        })
        const thirdClaim = await pairingCodes.claim({
          code: third.code,
          challenge,
          device: phone,
          delivery: 'bearer',
        })
        expect(await pairingCodes.decide(third.id, asBob, 'denied')).toBe(true)
        expect(
          await pairingCodes.redeem(
            { claimId: thirdClaim?.claimId ?? '', verifier },
            phone,
            'bearer',
            https(),
          ),
        ).toBe(undefined)
      })

      // 9 -----------------------------------------------------------------
      it('an edition hand-over code is stored hashed and redeemed exactly once', async () => {
        const code = `edition_${randomBytes(32).toString('base64url')}`
        const configured = await buildIdentity({ ...runtime.config, handOverCode: () => code })
        const source = await configured.core.deviceSignIns.create(
          alice.id,
          { kind: 'browser' },
          'cookie',
          https(),
        )
        const verifier = randomBytes(32).toString('base64url')
        const challenge = sha256Hex(verifier)
        await configured.core.codes.begin({ purpose: 'hand-over', challenge })
        const authorised = await configured.core.codes.authorise({
          challenge,
          accountId: alice.id,
          sourceSignInId: source.deviceSignInId,
        })
        expect(authorised).toMatchObject({ code })
        expect(await opened.stored('oneTimeCode', 'code_hash')).toContain(sha256Hex(code))
        const redeem = () =>
          configured.core.codes.redeem(
            { code, verifier, purpose: 'hand-over' },
            { kind: 'desktop' },
            'bearer',
            https(),
          )
        const signIn = issued(await redeem())
        expect(signIn.accountId).toBe(alice.id)
        expect(await redeem()).toBe(undefined)
      })

      test(8, async () => {
        const source = await core.deviceSignIns.create(
          alice.id,
          { kind: 'browser' },
          'cookie',
          https(),
          {
            expiresAt: new Date(Date.now() + 12 * DAY),
            fixed: false,
          },
        )
        const verifier = randomBytes(32).toString('base64url')
        const challenge = sha256Hex(verifier)
        const attempt = await core.codes.begin({ purpose: 'hand-over', challenge })
        expect(attempt.expiresAt.getTime() > Date.now() + 9 * 60_000).toBe(true)

        // Nobody can authorise with another account's sign-in, or an attempt that does not exist.
        expect(
          await core.codes.authorise({
            challenge,
            accountId: bob.id,
            sourceSignInId: source.deviceSignInId,
          }),
        ).toBe(undefined)
        expect(
          await core.codes.authorise({
            challenge: sha256Hex('another attempt'),
            accountId: alice.id,
            sourceSignInId: source.deviceSignInId,
          }),
        ).toBe('ended')
        const authorised = await core.codes.authorise({
          challenge,
          accountId: alice.id,
          sourceSignInId: source.deviceSignInId,
        })
        expect(typeof authorised === 'object').toBe(true)
        if (typeof authorised !== 'object') return
        expect(authorised.code).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(Buffer.from(authorised.code, 'base64url')).toHaveLength(32)
        // The code lives at most three minutes.
        expect(authorised.expiresAt.getTime() <= Date.now() + 3 * 60_000 + 1000).toBe(true)
        // An attempt is authorised once.
        expect(
          await core.codes.authorise({
            challenge,
            accountId: alice.id,
            sourceSignInId: source.deviceSignInId,
          }),
        ).toBe('ended')

        // Without the receiver's verifier, and with a wrong one, the code is refused and stays usable.
        expect(
          await core.codes.redeem(
            { code: authorised.code },
            { kind: 'desktop' },
            'cookie',
            https(),
          ),
        ).toBe(undefined)
        expect(
          await core.codes.redeem(
            { code: authorised.code, verifier: 'wrong' },
            { kind: 'desktop' },
            'cookie',
            https(),
          ),
        ).toBe(undefined)
        const handed = issued(
          await core.codes.redeem(
            { code: authorised.code, verifier },
            { kind: 'desktop' },
            'cookie',
            https(),
          ),
        )
        expect(await resolved(handed)).toBe(alice.id)
        expect(handed.deviceSignInId === source.deviceSignInId).toBe(false)
        // The new sign-in expires when the authorising one would, and is never renewed past it.
        const list = await core.deviceSignIns.listForAccount(alice.id)
        const sourceRow = list.find((entry) => entry.id === source.deviceSignInId)
        const handedRow = list.find((entry) => entry.id === handed.deviceSignInId)
        expect(handedRow?.kind).toBe('desktop')
        expect(handedRow?.expiresAt.getTime()).toBe(sourceRow?.expiresAt.getTime())
        const resolution = await core.credentials.resolve(requestOf(handed), https())
        expect(resolution.kind === 'device-sign-in' && resolution.renewDue).toBe(false)
        // The code and the attempt are spent together.
        expect(
          await core.codes.redeem(
            { code: authorised.code, verifier },
            { kind: 'desktop' },
            'cookie',
            https(),
          ),
        ).toBe(undefined)

        // Refused when the authorising sign-in has ended.
        const bobSource = await core.deviceSignIns.create(
          bob.id,
          { kind: 'browser' },
          'cookie',
          https(),
        )
        const bobVerifier = randomBytes(32).toString('base64url')
        await core.codes.begin({ purpose: 'hand-over', challenge: sha256Hex(bobVerifier) })
        const bobCode = await core.codes.authorise({
          challenge: sha256Hex(bobVerifier),
          accountId: bob.id,
          sourceSignInId: bobSource.deviceSignInId,
        })
        if (typeof bobCode !== 'object') return expect(typeof bobCode).toBe('object')
        await core.deviceSignIns.revoke(bobSource.deviceSignInId)
        expect(
          await core.codes.redeem(
            { code: bobCode.code, verifier: bobVerifier },
            { kind: 'desktop' },
            'cookie',
            https(),
          ),
        ).toBe(undefined)
        expect((await core.deviceSignIns.listForAccount(bob.id)).length).toBe(0)
        // Alice keeps both of hers.
        expect((await core.deviceSignIns.listForAccount(alice.id)).length).toBe(2)
      })

      // 10 ----------------------------------------------------------------
      test(9, async () => {
        const bobBrowser = issued(await signInAs('bob@example.test', BOB_PASSWORD))
        const bobPhone = issued(await signInAs('bob@example.test', BOB_PASSWORD, 'bearer'))
        const aliceBrowser = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
        const carol = await core.accounts.create({ name: 'Carol' })

        if (edition === 'cloud') {
          const noMail = await buildIdentity({
            ...editionConfig('cloud', harness, opened.database, clock, []),
            mail: null,
          })
          // Neither an admin nor the host can mint an account-wide reset,
          // whether the shared-account edition has mail configured or not.
          const before = opened.statements()
          for (const resetCore of [core, noMail.core]) {
            for (const createdBy of [alice.id, 'host']) {
              expect(
                await refusedWith(() =>
                  resetCore.codes.issue({
                    purpose: 'password-reset',
                    accountId: bob.id,
                    createdBy,
                  }),
                ),
              ).toBe('not-allowed')
            }
          }
          expect(opened.statements() - before).toBe(0)
          expect(await opened.stored('oneTimeCode', 'id')).toEqual([])
          expect(await core.accounts.verifyPassword(bob.id, BOB_PASSWORD)).toBe(true)
          expect(await resolved(bobBrowser)).toBe(bob.id)
          expect(await resolved(bobPhone)).toBe(bob.id)
          expect(await resolved(aliceBrowser)).toBe(alice.id)
        } else {
          const reset = await core.codes.issue({
            purpose: 'password-reset',
            accountId: bob.id,
            createdBy: alice.id,
          })
          expect(reset.expiresAt.getTime() > Date.now() + 23 * 60 * 60_000).toBe(true)
          const inspected = await core.codes.inspectPasswordReset(reset.code)
          expect(inspected?.email).toBe('bob@example.test')
          // It names Bob's account and nobody else's.
          expect(inspected?.accountId).toBe(bob.id)
          expect(await core.codes.inspectPasswordReset('no such code')).toBe(undefined)
          // A reset code is not a sign-in code, and trying it as one does not spend it.
          expect(
            await core.codes.redeem({ code: reset.code }, { kind: 'browser' }, 'cookie', https()),
          ).toBe(undefined)

          const redeemed = await core.codes.redeemPasswordReset({
            code: reset.code,
            password: 'bob has a new password',
          })
          expect(redeemed?.accountId).toBe(bob.id)
          expect(redeemed?.endedSignInIds.slice().sort()).toEqual(
            [bobBrowser.deviceSignInId, bobPhone.deviceSignInId].sort(),
          )
          // Every device sign-in of Bob's ended; Alice's did not.
          expect(await resolved(bobBrowser)).toBe('unauthenticated')
          expect(await resolved(bobPhone)).toBe('unauthenticated')
          expect(await resolved(aliceBrowser)).toBe(alice.id)
          // The old password is gone, the new one works, and the code is spent.
          expect(await signInAs('bob@example.test', BOB_PASSWORD)).toEqual({ refused: 'invalid' })
          expect(
            issued(await signInAs('bob@example.test', 'bob has a new password')).accountId,
          ).toBe(bob.id)
          expect(
            await core.codes.redeemPasswordReset({
              code: reset.code,
              password: 'a third password',
            }),
          ).toBe(undefined)
          expect(await core.accounts.verifyPassword(bob.id, 'a third password')).toBe(false)
          expect(await core.accounts.verifyPassword(alice.id, ALICE_PASSWORD)).toBe(true)

          // An account with no login method gets its first password by a reset code.
          const first = await core.codes.issue({
            purpose: 'password-reset',
            accountId: carol.id,
            createdBy: 'host',
          })
          expect((await core.codes.inspectPasswordReset(first.code))?.email).toBe(null)
          expect(
            await core.codes.redeemPasswordReset({
              code: first.code,
              password: 'carol first password',
            }),
          ).toEqual({ accountId: carol.id, endedSignInIds: [] })
          expect(await core.accounts.verifyPassword(carol.id, 'carol first password')).toBe(true)
        }
        // setPassword replaces a password and ends no device sign-in.
        await core.accounts.setPassword(alice.id, 'alice changed it')
        expect(await core.accounts.verifyPassword(alice.id, 'alice changed it')).toBe(true)
        expect(await resolved(aliceBrowser)).toBe(alice.id)
        // setPasswordHash does the same from a hash the edition's functions made.
        await core.accounts.setPasswordHash(carol.id, await runtime.hashPassword('carol staged it'))
        expect(await core.accounts.verifyPassword(carol.id, 'carol staged it')).toBe(true)
        expect(await core.accounts.verifyPassword(carol.id, 'carol first password')).toBe(false)
        // Anything that is not a hash of this edition is refused and changes
        // nothing: a password in clear, an empty string, another format.
        for (const notAHash of ['carol in clear', '', 'bcrypt$2b$10$abcdefghijklmnopqrstuv']) {
          expect(await refusedWith(() => core.accounts.setPasswordHash(carol.id, notAHash))).toBe(
            'password-hash-invalid',
          )
        }
        expect(await core.accounts.verifyPassword(carol.id, 'carol staged it')).toBe(true)
        expect(await core.accounts.verifyPassword(carol.id, 'carol in clear')).toBe(false)
      })

      // 11 ----------------------------------------------------------------
      test(10, async () => {
        const { database } = opened
        const selfHosted = await buildIdentity(
          editionConfig('self-hosted', harness, database, clock, []),
        )
        const cloud = await buildIdentity(editionConfig('cloud', harness, database, clock, []))
        expect(selfHosted.core.capabilities()).toEqual(SUITE_SELF_HOSTED_CAPABILITIES)
        expect(cloud.core.capabilities()).toEqual(SUITE_CLOUD_CAPABILITIES)
        const cloudWithoutMail = await buildIdentity({
          ...editionConfig('cloud', harness, database, clock, []),
          mail: null,
        })
        expect(cloudWithoutMail.core.capabilities()).toEqual({
          ...SUITE_CLOUD_CAPABILITIES,
          passwordReset: 'none',
          invitationDelivery: 'link',
          emailVerification: false,
        })
        const selfHostedWithMail = await buildIdentity({
          ...editionConfig('self-hosted', harness, database, clock, []),
          mail: { async send() {} },
        })
        expect(selfHostedWithMail.core.capabilities().passwordReset).toBe('mail')
        // The library's own routes are reachable only where the edition mounts them.
        expect(selfHosted.core.libraryHandler).toBe(undefined)
        expect(typeof cloud.core.libraryHandler).toBe('function')
        // The list is the same object for the life of the core.
        expect(core.capabilities()).toBe(core.capabilities())
        expect(core.capabilities()).toEqual(
          edition === 'self-hosted' ? SUITE_SELF_HOSTED_CAPABILITIES : SUITE_CLOUD_CAPABILITIES,
        )
      })

      // 12 ----------------------------------------------------------------
      test(11, async () => {
        // Plain HTTP from another machine: refused before anything is read.
        expect(
          await core.signIn.password(
            {
              email: 'alice@example.test',
              password: ALICE_PASSWORD,
              device: { kind: 'browser' },
              delivery: 'cookie',
            },
            plainNetwork(),
          ),
        ).toEqual({ refused: 'https_required' })
        const overHttps = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
        const before = opened.statements()
        expect((await core.credentials.resolve(requestOf(overHttps), plainNetwork())).kind).toBe(
          'https_required',
        )
        expect(opened.statements() - before).toBe(0)
        expect(
          await refusedWith(() =>
            core.deviceSignIns.create(alice.id, { kind: 'browser' }, 'cookie', plainNetwork()),
          ),
        ).toBe('https_required')
        expect(
          (await core.signIn.signOut(requestOf(overHttps), plainNetwork())).deviceSignInId,
        ).toBe(null)
        expect(await resolved(overHttps)).toBe(alice.id)

        const secure = overHttps.headers
          .getSetCookie()
          .find((c) => c.includes('session_token')) as string
        const secureName =
          edition === 'cloud' ? '__Host-podium.session_token' : '__Secure-podium.session_token'
        expect(secure.startsWith(`${secureName}=`)).toBe(true)
        expect(/;\s*path=\/(?:;|$)/i.test(secure)).toBe(true)
        expect(/;\s*secure/i.test(secure)).toBe(true)
        expect(/;\s*httponly/i.test(secure)).toBe(true)
        expect(/;\s*samesite=lax/i.test(secure)).toBe(true)
        const made = await core.deviceSignIns.create(bob.id, { kind: 'browser' }, 'cookie', https())
        const madeCookie = made.headers.getSetCookie()[0] as string
        expect(madeCookie.startsWith(`${secureName}=`)).toBe(true)
        expect(/;\s*path=\/(?:;|$)/i.test(madeCookie)).toBe(true)
        // App pages call the API with credentials; no sign-in cookie belongs on a parent domain.
        expect(/;\s*domain=/i.test(secure)).toBe(false)
        expect(/;\s*domain=/i.test(madeCookie)).toBe(false)

        if (edition === 'self-hosted') {
          // Plain HTTP on the same machine signs in, with the loopback cookie.
          const local = issued(
            await core.signIn.password(
              {
                email: 'bob@example.test',
                password: BOB_PASSWORD,
                device: { kind: 'desktop' },
                delivery: 'cookie',
              },
              loopback(),
            ),
          )
          const plain = local.headers
            .getSetCookie()
            .find((c) => c.includes('session_token')) as string
          expect(plain.startsWith('podium.session_token=')).toBe(true)
          expect(/;\s*secure/i.test(plain)).toBe(false)
          expect(/;\s*httponly/i.test(plain)).toBe(true)
          expect(/domain=/i.test(plain)).toBe(false)
          const onLoopback = await core.credentials.resolve(
            withCookie(cookiePair(local)),
            loopback(),
          )
          expect(onLoopback.kind === 'device-sign-in' && onLoopback.accountId).toBe(bob.id)
          // A bearer is never delivered or read over plain HTTP, same machine or not.
          expect(
            await core.signIn.password(
              {
                email: 'bob@example.test',
                password: BOB_PASSWORD,
                device: { kind: 'phone' },
                delivery: 'bearer',
              },
              loopback(),
            ),
          ).toEqual({ refused: 'https_required' })
          const bearer = issued(await signInAs('bob@example.test', BOB_PASSWORD, 'bearer'))
          expect((await core.credentials.resolve(requestOf(bearer), loopback())).kind).toBe(
            'unauthenticated',
          )
        } else {
          // A fixed hosted origin refuses plain HTTP even on the same machine.
          expect((await core.credentials.resolve(requestOf(overHttps), loopback())).kind).toBe(
            'https_required',
          )
          const denied = await core.libraryHandler!(
            new Request('https://api.podium.test/platform/auth/sign-out', {
              method: 'POST',
              headers: {
                origin: 'https://app.staging.podium.test',
                cookie: cookiePair(overHttps),
                'content-type': 'application/json',
              },
              body: '{}',
            }),
            https(),
          )
          expect(denied.status).toBe(403)
          expect(await resolved(overHttps)).toBe(alice.id)

          // Even a manually forwarded production credential fails under staging's own secret.
          const staging = await buildIdentity({
            ...runtime.config,
            secret: 'a-separate-staging-signing-secret-for-this-test',
            hosts: {
              kind: 'fixed',
              authUrl: 'https://api.staging.podium.test',
              appOrigin: 'https://app.staging.podium.test',
            },
          })
          expect((await staging.core.credentials.resolve(requestOf(overHttps), https())).kind).toBe(
            'unauthenticated',
          )

          const cleanup = await buildIdentity({
            ...runtime.config,
            hosts: {
              kind: 'fixed',
              authUrl: 'https://api.podium.test',
              appOrigin: 'https://app.podium.test',
              retiredCookieDomain: 'podium.test',
            },
          })
          const replaced = await cleanup.core.deviceSignIns.create(
            alice.id,
            { kind: 'browser' },
            'cookie',
            https(),
          )
          const [current, retiredHost, retiredDomain] = replaced.headers.getSetCookie()
          expect(current?.startsWith('__Host-podium.session_token=')).toBe(true)
          expect(/;\s*domain=/i.test(current ?? '')).toBe(false)
          expect(retiredHost).toBe(
            '__Secure-podium.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
          )
          expect(retiredDomain).toBe(
            '__Secure-podium.session_token=; Max-Age=0; Domain=podium.test; Path=/; HttpOnly; Secure; SameSite=Lax',
          )
        }
      })

      // 13 ----------------------------------------------------------------
      test(12, async () => {
        const counts = async () => ({
          accounts: (await opened.stored('user', 'id')).length,
          methods: (await opened.stored('account', 'id')).length,
          signIns: (await opened.stored('session', 'id')).length,
          codes: (await opened.stored('oneTimeCode', 'id')).length,
        })
        const before = await counts()
        let inside: Awaited<ReturnType<typeof counts>> | undefined
        let message = ''
        try {
          await runtime.transaction(async () => {
            // The library writes the account and the device sign-in; the package
            // writes the login method and the code.
            const carol = await core.accounts.create({
              name: 'Carol',
              email: 'carol@example.test',
              passwordHash: await runtime.hashPassword('carol password'),
            })
            await core.deviceSignIns.create(carol.id, { kind: 'browser' }, 'cookie', https())
            await core.codes.issue({
              purpose: 'transfer-claim',
              accountId: carol.id,
              createdBy: 'host',
            })
            await core.accounts.updateProfile(alice.id, { name: 'Alice Changed' })
            inside = {
              accounts: (await core.accounts.byEmail('carol@example.test'))
                ? before.accounts + 1
                : 0,
              methods: (await core.accounts.hasPassword(carol.id)) ? before.methods + 1 : 0,
              signIns: before.signIns + (await core.deviceSignIns.listForAccount(carol.id)).length,
              codes: before.codes + 1,
            }
            throw new Error('roll back')
          })
        } catch (error) {
          message = (error as Error).message
        }
        expect(message).toBe('roll back')
        // Inside the transaction the writes were visible to it.
        expect(inside).toEqual({
          accounts: before.accounts + 1,
          methods: before.methods + 1,
          signIns: before.signIns + 1,
          codes: before.codes + 1,
        })
        // After the rollback none of them exists, and Alice is as she was.
        expect(await counts()).toEqual(before)
        expect(await core.accounts.byEmail('carol@example.test')).toBe(undefined)
        expect((await core.accounts.get(alice.id))?.name).toBe('Alice')

        // The same writes, committed, all stay.
        await runtime.transaction(async () => {
          const carol = await core.accounts.create({
            name: 'Carol',
            email: 'carol@example.test',
            passwordHash: await runtime.hashPassword('carol password'),
          })
          await core.deviceSignIns.create(carol.id, { kind: 'browser' }, 'cookie', https())
          await core.codes.issue({
            purpose: 'transfer-claim',
            accountId: carol.id,
            createdBy: 'host',
          })
        })
        expect(await counts()).toEqual({
          accounts: before.accounts + 1,
          methods: before.methods + 1,
          signIns: before.signIns + 1,
          codes: before.codes + 1,
        })
        // An operation that fails half-way leaves nothing behind: the address is taken
        // only after the library would have written, so the check runs first and no row is made.
        expect(
          await refusedWith(() =>
            core.accounts.create({ name: 'Carol Again', email: 'carol@example.test' }),
          ),
        ).toBe('email-taken')
        expect((await counts()).accounts).toBe(before.accounts + 1)
      })

      // 14 ----------------------------------------------------------------
      test(13, async () => {
        /** The stored row of a sign-in: its creation and its authentication time. */
        const row = async (id: string) => {
          const [found] = await signInById(runtime.db()).run({ id, now: clock() })
          return found
        }
        /** A desktop sign-in handed over from `sourceId`, as the cloud's handoff makes it. */
        const handOver = async (accountId: string, sourceId: string) => {
          const verifier = randomBytes(32).toString('base64url')
          await core.codes.begin({ purpose: 'hand-over', challenge: sha256Hex(verifier) })
          const authorised = await core.codes.authorise({
            challenge: sha256Hex(verifier),
            accountId,
            sourceSignInId: sourceId,
          })
          if (typeof authorised !== 'object') throw new Error(`not authorised: ${authorised}`)
          return issued(
            await core.codes.redeem(
              { code: authorised.code, verifier, purpose: 'hand-over' },
              { kind: 'desktop' },
              'bearer',
              https(),
            ),
          )
        }

        // A password sign-in is a proof of identity made when it is created.
        const signedIn = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
        const fresh = await row(signedIn.deviceSignInId)
        expect(fresh?.authenticatedAt?.getTime()).toBe(fresh?.createdAt.getTime())
        expect(await core.deviceSignIns.isFresh(signedIn.deviceSignInId, alice.id)).toBe(true)
        expect(await core.deviceSignIns.isFresh(signedIn.deviceSignInId, bob.id)).toBe(false)
        expect(await core.deviceSignIns.isFresh('missing-sign-in', alice.id)).toBe(false)
        const expired = await core.deviceSignIns.create(
          alice.id,
          { kind: 'browser' },
          'cookie',
          https(),
          { expiresAt: new Date(clock().getTime() - 1), fixed: true },
        )
        expect(await core.deviceSignIns.isFresh(expired.deviceSignInId, alice.id)).toBe(false)

        // A hand-over from a sign-in authenticated two hours ago is just as old,
        // although its own row is created now; so is a hand-over from that one.
        const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000)
        const source = await core.deviceSignIns.create(
          alice.id,
          { kind: 'browser' },
          'cookie',
          https(),
          { expiresAt: new Date(Date.now() + 12 * DAY), fixed: false },
          { authenticatedAt: twoHoursAgo },
        )
        const handed = await handOver(alice.id, source.deviceSignInId)
        const handedRow = await row(handed.deviceSignInId)
        expect(handedRow?.authenticatedAt?.getTime()).toBe(twoHoursAgo.getTime())
        expect(await core.deviceSignIns.isFresh(source.deviceSignInId, alice.id)).toBe(false)
        expect(await core.deviceSignIns.isFresh(handed.deviceSignInId, alice.id)).toBe(false)
        expect((handedRow?.createdAt.getTime() ?? 0) > twoHoursAgo.getTime() + 3_500_000).toBe(true)
        const again = await handOver(alice.id, handed.deviceSignInId)
        expect((await row(again.deviceSignInId))?.authenticatedAt?.getTime()).toBe(
          twoHoursAgo.getTime(),
        )
        // A source whose authentication time is unknown hands over an unknown one.
        const carried = await core.deviceSignIns.create(
          alice.id,
          { kind: 'browser' },
          'cookie',
          https(),
          undefined,
          { authenticatedAt: null },
        )
        const fromCarried = await handOver(alice.id, carried.deviceSignInId)
        expect((await row(fromCarried.deviceSignInId))?.authenticatedAt).toBe(null)
        expect(await core.deviceSignIns.isFresh(fromCarried.deviceSignInId, alice.id)).toBe(false)

        // Revoking the source ends every sign-in handed over from it, transitively.
        expect(await resolved(again)).toBe(alice.id)
        await core.deviceSignIns.revoke(source.deviceSignInId, { byAccount: alice.id })
        expect(await resolved(handed)).not.toBe(alice.id)
        expect(await resolved(again)).not.toBe(alice.id)
        expect(await core.deviceSignIns.isFresh(handed.deviceSignInId, alice.id)).toBe(false)
        expect(await resolved(signedIn)).toBe(alice.id)

        // Signing the source out ends it too.
        const bobBrowser = issued(await signInAs('bob@example.test', BOB_PASSWORD))
        const bobDesktop = await handOver(bob.id, bobBrowser.deviceSignInId)
        expect(await resolved(bobDesktop)).toBe(bob.id)
        await core.signIn.signOut(requestOf(bobBrowser), https())
        expect(await resolved(bobDesktop)).not.toBe(bob.id)

        // Ending every other sign-in from a handed-over one keeps the one asking.
        const kept = await handOver(alice.id, signedIn.deviceSignInId)
        await core.deviceSignIns.revokeAllForAccount(alice.id, kept.deviceSignInId)
        expect(await resolved(kept)).toBe(alice.id)
        expect(await resolved(signedIn)).not.toBe(alice.id)
        expect(
          (await core.deviceSignIns.listForAccount(alice.id)).map((entry) => entry.id),
        ).toEqual([kept.deviceSignInId])

        // A phone pairing is the same: the approving sign-in is its source (POD-8686).
        const pairingCodes = core.codes.forWorkspace('ws_pairing')
        const phone = { kind: 'phone' as const, name: 'Pixel', deviceId: 'pixel-13' }
        const pairPhone = async (approver: { accountId: string; signInId: string }) => {
          const verifier = randomBytes(32).toString('base64url')
          const pairing = await pairingCodes.issue({
            purpose: 'pair-device',
            accountId: approver.accountId,
            createdBy: approver.signInId,
          })
          const claim = await pairingCodes.claim({
            code: pairing.code,
            challenge: sha256Hex(verifier),
            device: phone,
            delivery: 'bearer',
          })
          if (!claim) throw new Error('not claimed')
          return {
            approve: (by = approver) => pairingCodes.decide(pairing.id, by, 'approved'),
            redeem: () =>
              pairingCodes.redeem({ claimId: claim.claimId, verifier }, phone, 'bearer', https()),
          }
        }
        const oldBrowser = await core.deviceSignIns.create(
          alice.id,
          { kind: 'browser' },
          'cookie',
          https(),
          { expiresAt: new Date(Date.now() + 12 * DAY), fixed: false },
          { authenticatedAt: twoHoursAgo },
        )
        const byOldBrowser = { accountId: alice.id, signInId: oldBrowser.deviceSignInId }
        const pairing = await pairPhone(byOldBrowser)
        // Only a live sign-in of the account itself approves.
        const bobAgain = issued(await signInAs('bob@example.test', BOB_PASSWORD))
        expect(
          await pairing.approve({ accountId: alice.id, signInId: bobAgain.deviceSignInId }),
        ).toBe(false)
        expect(await pairing.approve()).toBe(true)
        const paired = issued(await pairing.redeem())
        const pairedRow = await row(paired.deviceSignInId)
        expect(pairedRow?.authenticatedAt?.getTime()).toBe(twoHoursAgo.getTime())
        expect(await core.deviceSignIns.isFresh(paired.deviceSignInId, alice.id)).toBe(false)
        expect(await resolved(paired)).toBe(alice.id)
        await core.deviceSignIns.revoke(oldBrowser.deviceSignInId, { byAccount: alice.id })
        expect(await resolved(paired)).not.toBe(alice.id)

        // An approval whose sign-in has ended pairs nothing.
        const laterBrowser = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
        const byLater = { accountId: alice.id, signInId: laterBrowser.deviceSignInId }
        const orphaned = await pairPhone(byLater)
        expect(await orphaned.approve()).toBe(true)
        await core.deviceSignIns.revoke(laterBrowser.deviceSignInId, { byAccount: alice.id })
        expect(await orphaned.redeem()).toBe(undefined)
        expect(await pairPhone(byLater).then((next) => next.approve())).toBe(false)
      })

      if (edition === 'cloud') {
        for (const delivery of ['cookie', 'bearer'] as const) {
          it(`unlinking a provider requires recent authentication of a handed-over ${delivery}`, async () => {
            const aliceProvider = await runtime.library.internalAdapter.linkAccount({
              userId: alice.id,
              providerId: 'github',
              accountId: 'alice-github',
            })
            const bobProvider = await runtime.library.internalAdapter.linkAccount({
              userId: bob.id,
              providerId: 'github',
              accountId: 'bob-github',
            })
            const methods = async () => (await opened.stored('account', 'id')).sort()
            const before = await methods()
            const handOver = async (source: IssuedSignIn) => {
              const verifier = randomBytes(32).toString('base64url')
              const challenge = sha256Hex(verifier)
              await core.codes.begin({ purpose: 'hand-over', challenge })
              const authorised = await core.codes.authorise({
                challenge,
                accountId: source.accountId,
                sourceSignInId: source.deviceSignInId,
              })
              if (typeof authorised !== 'object') throw new Error(`not authorised: ${authorised}`)
              return issued(
                await core.codes.redeem(
                  { code: authorised.code, verifier, purpose: 'hand-over' },
                  { kind: 'desktop' },
                  delivery,
                  https(),
                ),
              )
            }
            const unlink = (
              caller: IssuedSignIn | Headers,
              path = '/unlink-account',
              form = false,
            ) => {
              if (!core.libraryHandler) throw new Error('Missing cloud library routes')
              const headers = new Headers(
                caller instanceof Headers ? caller : requestOf(caller).headers,
              )
              headers.set('origin', 'https://app.podium.test')
              headers.set(
                'content-type',
                form ? 'application/x-www-form-urlencoded' : 'application/json',
              )
              return core.libraryHandler(
                new Request(`https://api.podium.test/platform/auth${path}`, {
                  method: 'POST',
                  headers,
                  body: form
                    ? new URLSearchParams({ accountId: aliceProvider.id })
                    : JSON.stringify({ accountId: aliceProvider.id }),
                }),
                https(),
              )
            }

            // Both rows are created now, but neither proves the person signed in recently.
            for (const authenticatedAt of [new Date(Date.now() - 2 * 3_600_000), null]) {
              const source = await core.deviceSignIns.create(
                alice.id,
                { kind: 'browser' },
                'cookie',
                https(),
                undefined,
                { authenticatedAt },
              )
              const handed = await handOver(source)
              for (const path of [
                '/unlink-account',
                '/unlink-account/',
                '/unlink-account?test=1',
              ]) {
                const response = await unlink(handed, path)
                expect(response.status).toBe(403)
                expect(await response.json()).toMatchObject({ code: 'SESSION_NOT_FRESH' })
                expect(await methods()).toEqual(before)
              }
              expect((await unlink(handed, '/unlink-account', true)).status).toBe(403)
              expect(await methods()).toEqual(before)
            }

            // A fresh bearer of Bob cannot authorise the library falling back
            // to Alice's stale cookie when its token separator is escaped.
            const staleCookie = await core.deviceSignIns.create(
              alice.id,
              { kind: 'browser' },
              'cookie',
              https(),
              undefined,
              { authenticatedAt: new Date(Date.now() - 2 * 3_600_000) },
            )
            const bobBearer = issued(await signInAs('bob@example.test', BOB_PASSWORD, 'bearer'))
            const mixed = new Headers({
              cookie: cookiePair(staleCookie),
              authorization: `Bearer ${signedValue(bobBearer).replace('.', '%2E')}`,
            })
            expect((await unlink(mixed)).ok).toBe(false)
            expect(await methods()).toEqual(before)

            // Recent password proof survives the hand-over and still permits unlinking.
            const recent = issued(await signInAs('alice@example.test', ALICE_PASSWORD))
            const handed = await handOver(recent)
            expect((await unlink(handed)).status).toBe(200)
            expect(await methods()).toEqual(before.filter((id) => id !== aliceProvider.id))
            expect(await methods()).toContain(bobProvider.id)
          })
        }
      }
    })

    membershipCases({
      runner,
      harness,
      edition,
      configOf: (database, clock) => editionConfig(edition, harness, database, clock, []),
      record: (name) => {
        ran.set(name, (ran.get(name) ?? new Set()).add(edition))
      },
    })
  }

  // A case counts only when it ran under both configurations.
  return {
    casesRun: () => [...ran].filter(([, editions]) => editions.size === 2).map(([name]) => name),
  }
}
