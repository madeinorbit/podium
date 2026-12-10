/**
 * WHAT PODIUM LEFT ON A MACHINE, REMOVED, AND A PERSON'S BROWSER SIGN-INS CLEARED, AS A PERSON
 * SEES THEM (POD-8075).
 *
 * `login.remove` and `home.remove` are asked by the server, never by a person: when a credential
 * is removed everywhere, its member leaves, or a sign-in no longer needs the home it made. Their
 * records are about the machine. Each failure says what may be left there: "A login file may
 * remain on <machine>", "A home folder may remain on <machine>". `desktop.clear-sign-ins` is a
 * person's own ask ("Clear sign-ins" on a machine's settings). Nothing here names a file's
 * contents or a site: a result holds an outcome, a count and the machine's own words.
 */

import type {
  DesktopClearSignInsCommandResult,
  HomeRemoveCommandResult,
  LoginRemoveCommandResult,
} from '../messages/machine-commands'
import { defineCommandStatus } from './define'

const errorDetail = (result: { readonly error?: string }) =>
  result.error ? [result.error] : undefined

/** The sentence of a failed login file removal. */
export const LOGIN_MAY_REMAIN = 'A login file may remain on {machine}.'
/** The sentence of a failed home removal. */
export const HOME_MAY_REMAIN = 'A home folder may remain on {machine}.'

export const loginRemoveStatus = defineCommandStatus<Partial<LoginRemoveCommandResult>>({
  kind: 'login.remove',
  title: 'Remove copied login',
  running: 'Removing the copied login file',
  done: (result) =>
    result.outcome === 'changed'
      ? 'Another login is there now; it was left in place'
      : result.outcome === 'absent'
        ? 'The login file was already gone'
        : 'Login file removed',
  cancel: 'never',
  detail: errorDetail,
  reasons: {
    'remove-failed': `${LOGIN_MAY_REMAIN} It could not be removed; see the detail.`,
    'machine-deleted': `${LOGIN_MAY_REMAIN} The machine was removed before it reported back.`,
    'unknown-kind': `${LOGIN_MAY_REMAIN} Podium there is too old to remove it. Update it.`,
  },
})

export const homeRemoveStatus = defineCommandStatus<Partial<HomeRemoveCommandResult>>({
  kind: 'home.remove',
  title: 'Remove harness home',
  running: 'Removing the home folder',
  done: (result) =>
    result.outcome === 'absent' ? 'The home folder was already gone' : 'Home folder removed',
  cancel: 'never',
  detail: errorDetail,
  reasons: {
    'remove-failed': `${HOME_MAY_REMAIN} It could not be removed; see the detail.`,
    'no-homes': `${HOME_MAY_REMAIN} Podium there keeps no harness homes.`,
    'machine-deleted': `${HOME_MAY_REMAIN} The machine was removed before it reported back.`,
    'unknown-kind': `${HOME_MAY_REMAIN} Podium there is too old to remove it. Update it.`,
  },
})

/** What a person reads when the clear did not reach the machine. */
export const NOT_CONNECTED = '{machine} is not connected.'

export const desktopClearSignInsStatus = defineCommandStatus<
  Partial<DesktopClearSignInsCommandResult>
>({
  kind: 'desktop.clear-sign-ins',
  title: 'Clear browser sign-ins',
  running: 'Clearing your browser sign-ins',
  done: (result) =>
    result.signedInSites === undefined || result.signedInSites === 0
      ? 'Signed out everywhere'
      : `Still signed in to ${result.signedInSites} ${result.signedInSites === 1 ? 'site' : 'sites'}`,
  cancel: 'before-start',
  detail: errorDetail,
  reasons: {
    'start-by-passed': `${NOT_CONNECTED} Nothing was cleared.`,
    'clear-failed': 'The sign-ins could not be cleared; see the detail.',
    'timed-out': 'Clearing took longer than a minute and was stopped. Try again.',
  },
})
