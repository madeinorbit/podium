/**
 * A SHORT-LIVED CODE IS THE DATABASE'S, NOT A PROCESS'S: FOUR SCENARIOS OVER TWO CORE PROCESSES
 * (POD-7998; design POD-7997 sections 2.3 to 2.5).
 *
 * A code that one server process issues and a person, or a machine, then redeems must work in
 * any process over the same database, exactly once, never after its expiry, and across a
 * restart. Each scenario below runs over a `core-test-cluster` of two processes (index 0 is A,
 * 1 is B) and a {@link SharedCodeSubject} that says how to issue, redeem and expire the kind of
 * code under test. A scenario throws, naming what it saw, when the rule does not hold, and
 * returns its observations for the test to assert further.
 *
 * Machine pairing codes are the first subject (`machine-pairing.core-process.bun.test.ts`);
 * ChatGPT sign-in attempts are the second (`chatgpt-sign-in.core-process.bun.test.ts`, POD-7999);
 * their listener callbacks reuse these too (POD-8000).
 */

/** What a scenario needs of the cluster. */
export interface SharedCodeCluster {
  start(index: number): Promise<unknown>
  stop(index: number): Promise<void>
}

/** The kind of code under test, as the test drives it through the processes. */
export interface SharedCodeSubject<Code> {
  /** Issue one code through process `index`. */
  issue(index: number): Promise<Code>
  /**
   * Redeem `code` through process `index`: `{ accepted: true }`, or the refusal the person (or
   * machine) would see.
   */
  redeem(index: number, code: Code): Promise<SharedCodeOutcome>
  /** Move every saved code of this kind past its expiry, as the clock passing its lifetime would. */
  expire(): Promise<void>
}

export type SharedCodeOutcome = { readonly accepted: true } | { readonly refused: string }

const A = 0
const B = 1

const describeOutcome = (outcome: SharedCodeOutcome) =>
  'accepted' in outcome ? 'accepted' : `refused (${outcome.refused})`

function expectAccepted(outcome: SharedCodeOutcome, what: string): void {
  if (!('accepted' in outcome)) throw new Error(`${what}: ${describeOutcome(outcome)}`)
}

function expectRefused(outcome: SharedCodeOutcome, what: string): string {
  if ('accepted' in outcome) throw new Error(`${what}: accepted`)
  return outcome.refused
}

/**
 * Issued in A, redeemed in B: accepted. Then redeemed again, in A and in B: both refused, so it
 * was single use across the processes. Returns the two refusals.
 */
export async function issueInARedeemInB<Code>(
  subject: SharedCodeSubject<Code>,
): Promise<{ readonly code: Code; readonly refusals: readonly string[] }> {
  const code = await subject.issue(A)
  expectAccepted(await subject.redeem(B, code), 'a code issued in process A, redeemed in B')
  const refusals = [
    expectRefused(await subject.redeem(A, code), 'the same code redeemed again in A'),
    expectRefused(await subject.redeem(B, code), 'the same code redeemed again in B'),
  ]
  return { code, refusals }
}

/**
 * Two redeems of one code at the same moment, one in A and one in B: exactly one is accepted.
 * Returns the loser's refusal.
 */
export async function twoRedeemsAtOnce<Code>(
  subject: SharedCodeSubject<Code>,
): Promise<{ readonly refusal: string }> {
  const code = await subject.issue(A)
  const outcomes = await Promise.all([subject.redeem(A, code), subject.redeem(B, code)])
  const accepted = outcomes.filter((outcome) => 'accepted' in outcome)
  if (accepted.length !== 1) {
    throw new Error(
      `two redeems at once: expected exactly one accepted, saw ${outcomes.map(describeOutcome).join(' and ')}`,
    )
  }
  const loser = outcomes.find((outcome) => !('accepted' in outcome))
  return { refusal: expectRefused(loser ?? { accepted: true }, 'the second redeem') }
}

/**
 * Issued in A, then past its expiry before any process cleaned it up: refused in B. Returns the
 * refusal.
 */
export async function expiredIsRefused<Code>(
  subject: SharedCodeSubject<Code>,
): Promise<{ readonly refusal: string }> {
  const code = await subject.issue(A)
  await subject.expire()
  return { refusal: expectRefused(await subject.redeem(B, code), 'an expired code redeemed in B') }
}

/**
 * Issued in A; then both processes stop and start again (a server update between issue and
 * redeem); the code is redeemed in the restarted A: accepted. Nothing of it lived in a
 * process's memory.
 */
export async function survivesRestart<Code>(
  cluster: SharedCodeCluster,
  subject: SharedCodeSubject<Code>,
): Promise<{ readonly code: Code }> {
  const code = await subject.issue(A)
  await cluster.stop(B)
  await cluster.stop(A)
  await cluster.start(A)
  await cluster.start(B)
  expectAccepted(await subject.redeem(A, code), 'a code issued before a restart, redeemed after')
  return { code }
}
