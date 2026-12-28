/**
 * HOW A HARNESS GETS SIGNED IN IN A CLOUD SANDBOX, IN ONE SENTENCE (POD-9336; design record
 * docs/design/cloud-sandboxes.md 3.7), for the person who picks "Cloud" for it. The way is the
 * harness adapter's declaration, served to clients as its descriptor's `sandboxLogin`.
 */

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
