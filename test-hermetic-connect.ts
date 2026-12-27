/**
 * PODIUM CONNECT IS OFF IN TESTS. A test's server with a public URL would otherwise register a
 * throwaway installation with the real service, and its daemon would look a lost server up there
 * (that lookup does not read the switch, so the address is replaced as well; `.invalid` never
 * resolves). `test-hermetic-env.ts` sets both for every test, children included. A test that
 * starts a process on an environment of its own, stripped of `PODIUM_*`, spreads this in.
 *
 * A test of Connect itself sets both to its own fake.
 */
export const TEST_CONNECT_ENV = {
  PODIUM_CONNECT: 'off',
  PODIUM_CONNECT_URL: 'https://connect.invalid',
} as const
