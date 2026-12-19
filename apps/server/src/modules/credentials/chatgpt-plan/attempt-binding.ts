/**
 * The vault binding of a ChatGPT sign-in attempt's sealed `{ nonce, verifier }` (POD-7999):
 * the attempt id, so they open on no other row. Its own module so the workspace package
 * (POD-9145, `workspace-package/sealed.ts`) names it without the sign-in flow.
 */

/** The vault binding type of an attempt's sealed `{ nonce, verifier }`. */
export const CHATGPT_SIGN_IN_ATTEMPT_SECRET_TYPE = 'openai.chatgpt-plan.sign-in-attempt'

/** The vault binding of an attempt's secrets: the attempt id, so they open on no other row. */
export const attemptBinding = (attemptId: string) => ({
  credentialId: attemptId,
  type: CHATGPT_SIGN_IN_ATTEMPT_SECRET_TYPE,
  version: 1,
})
