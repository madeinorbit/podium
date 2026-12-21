/**
 * EVERY QUEUED COMMAND IS ON THE ENTRY POINT (POD-6350, plan Task 10).
 *
 * Read off the registry the server actually composes, so a family that stopped
 * registering, or registered under another name, fails here rather than as a
 * client write that `sync.submit` answers "unknown command".
 */

import {
  MAIL_ISSUE_COMMANDS,
  RECORD_CONTRACTS,
  SESSION_ISSUE_COMMANDS,
  STRUCTURE_ISSUE_COMMANDS,
} from '@podium/commands'
import { afterEach, describe, expect, it } from 'vitest'
import { API_SYNC_REGISTRATIONS } from '../../api-services'
import { disposeOracles, makeOracle } from '../sessions/oracle-support'
import { FAMILY_COMMAND_NAMES } from './family-commands'

/** The effect record commands (POD-6393), registered beside the others. */
const EFFECT_COMMAND_NAMES = ['effects.create', 'effects.cancel', 'effects.dismiss']

import { OUTBOX_COMMAND_NAMES } from './outbox-commands'

afterEach(() => disposeOracles())

describe('the outbox commands on sync.submit', () => {
  it('the composed registry holds exactly the queued, the generic record and the family commands', async () => {
    const o = await makeOracle()

    // The generic create, edit and remove (POD-6391) sit beside the queued
    // commands they replace, one family at a time (POD-6355); the families'
    // own writes follow them onto the entry point (POD-6359).
    expect(o.reg.services.syncWrite.registry.names().sort()).toEqual(
      [
        ...new Set([
          // What every process serves, on the api services' registry (POD-8186).
          ...API_SYNC_REGISTRATIONS,
          ...OUTBOX_COMMAND_NAMES,
          ...Object.keys(RECORD_CONTRACTS),
          ...EFFECT_COMMAND_NAMES,
          ...FAMILY_COMMAND_NAMES,
          // The issue structure writes (POD-6413), on the issue family's registration.
          ...STRUCTURE_ISSUE_COMMANDS.map((proc) => `issues.${proc}`),
          ...SESSION_ISSUE_COMMANDS.map((proc) => `issues.${proc}`),
          // An issue's agent mail (POD-6525).
          ...MAIL_ISSUE_COMMANDS.map((proc) => `issues.${proc}`),
          // The retired per-user cursor write (LEGACY remove-after 2027-03).
          'records.userReadPosition.edit',
        ]),
      ].sort(),
    )
  })

  it('every registration is at the version the client queues it under (1)', async () => {
    const o = await makeOracle()

    for (const name of OUTBOX_COMMAND_NAMES) {
      expect(o.reg.services.syncWrite.registry.lookup(name)?.version, name).toBe(1)
    }
  })
})
