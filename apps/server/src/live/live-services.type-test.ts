/**
 * NO LIVE PART IN THE API SERVICES, AS A NEGATIVE FIXTURE (POD-8167; design "API without session
 * objects", POD-8105, task 15 D).
 *
 * Every `LiveServices` member carries the live brand (`live-part.ts`) and every `ApiServices`
 * member refuses it. Each `@ts-expect-error` below hands a live member to an api member of a
 * compatible shape; the directive passes only while tsc rejects the line under it. If the brand
 * stops refusing, the directive goes unused and TS2578 fails `bun run typecheck`. The positive
 * cases are the other half: the same object without the brand is accepted, so the refusal is the
 * brand's and not the shape's.
 *
 * Nothing here runs: the values are declared, never made, and no test imports this file.
 */

import type { ApiServices } from '../api-services'
import type { CredentialSwitcher } from '../modules/sessions/switch-credential'
import type { LiveServices } from './live-services'

declare const live: LiveServices
declare const plainSwitcher: CredentialSwitcher

// Positive: the unbranded switcher has the api member's shape.
export const accepted: ApiServices['credentialSwitch'] = plainSwitcher

// @ts-expect-error a live member is not an api member, whatever its shape.
export const refused: ApiServices['credentialSwitch'] = live.credentialSwitch

/** An api services object whose one member came from the live services. */
export function apiWithLiveMember(api: ApiServices): ApiServices {
  // @ts-expect-error the spread keeps the api members; the live one is refused.
  return { ...api, credentialSwitch: live.credentialSwitch }
}

/** The positive half of the spread: the api member itself is accepted. */
export function apiWithApiMember(api: ApiServices): ApiServices {
  return { ...api, credentialSwitch: api.credentialSwitch }
}
