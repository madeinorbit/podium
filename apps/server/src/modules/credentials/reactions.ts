/**
 * A SIGN-IN OR LOGIN TERMINAL ENDED (POD-7810): its attempt moves on from the saved exit, in
 * whichever process saved it. The machine process saves an exit its daemon reported; an api
 * process saves the failed start of a run it cancelled; the background worker saves one it
 * expired. The handler reads the row as it is now and takes the exit code from it.
 *
 * Both moves are guarded (the exit is recorded once on an open attempt; a login moves only from
 * `running`), so a second run changes nothing. A session's removal is handled in its own
 * transaction (`session-remove-command.ts`).
 */
import { asSessionId } from '@podium/model'
import { sessions } from '../../migrations/schema'
import { commandEndedContext } from '../machine-commands'
import { defineReaction } from '../reactions/define'
import { nativeLoginTerminalExited } from './native-login'
import { signInTerminalExited } from './sign-in-attempts'

/** A failed start saves no exit code of its own: it is the -1 of a process that never ran. */
const NO_EXIT_CODE = -1

export const credentialsTerminalExited = defineReaction({
  id: 'credentials.terminal-exited',
  description: 'Move a sign-in or login attempt on once its terminal session has exited.',
  on: {
    kind: 'session',
    sources: [{ table: sessions, ops: ['u'], columns: [sessions.status] }],
  },
  when: (change) =>
    change.op !== 'remove' &&
    (change.value === undefined ||
      (change.value as { readonly status?: unknown }).status === 'exited'),
  key: 'record',
  maxItems: 1,
  run: async (ctx) => {
    const store = ctx.store
    if (store === undefined) throw new Error('a terminal exit requires a workspace')
    const sessionId = asSessionId(ctx.recordId)
    const now = Date.now()
    return await ctx.commit(async () => {
      const session = await store.sessions.getSession(sessionId)
      if (session?.status !== 'exited') return
      const code = session.exitCode ?? NO_EXIT_CODE
      await signInTerminalExited(commandEndedContext(store), sessionId, code, now)
      await nativeLoginTerminalExited(store, sessionId, code, now)
    }, 'done')
  },
})
