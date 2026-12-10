import { describe, expect, it } from 'vitest'
import { ControlMessage } from './control'
import { DaemonMessage } from './daemon'
import {
  DEFAULT_HOME_ID,
  HOME_HARNESSES,
  homeIdFor,
  parseHomeId,
  parsePodiumHomeId,
  podiumHomeId,
} from './homes'
import {
  HomeEnsureCommandBody,
  HomeRemoveCommandBody,
  LoginRemoveCommandBody,
  MACHINE_COMMAND_KINDS,
} from './machine-commands'

const CRED = 'cred_0b6f6f5e-2d43-4f7a-9d55-6a1f7c3e0e11'

describe('home ids', () => {
  it('round-trips a credential and harness', () => {
    const id = homeIdFor(CRED, 'codex')
    expect(id).toBe(`${CRED}:codex`)
    expect(parseHomeId(id)).toEqual({ credentialId: CRED, harness: 'codex' })
  })

  it('names no Podium home for the default directory', () => {
    expect(parseHomeId(DEFAULT_HOME_ID)).toBeNull()
  })

  it('refuses ids that could leave the homes directory or name a harness without homes', () => {
    for (const bad of [
      '../x:codex',
      'cred_../..:codex',
      `${CRED}:cursor`,
      `${CRED}:codex:extra`,
      `${CRED}/codex`,
      'cred_:codex',
      `${CRED}:`,
    ]) {
      expect(parseHomeId(bad), bad).toBeNull()
    }
    expect(() => homeIdFor('../x', 'codex')).toThrow()
  })

  it('holds homes for the harnesses whose folders Podium can move', () => {
    expect([...HOME_HARNESSES]).toEqual([
      'claude-code',
      'codex',
      'grok',
      'pi',
      'antigravity',
      'opencode',
    ])
  })

  it('names the Podium home of OpenCode, Pi and Grok', () => {
    expect(podiumHomeId('opencode')).toBe('podium:opencode')
    expect(parsePodiumHomeId('podium:opencode')).toBe('opencode')
    expect(podiumHomeId('pi')).toBe('podium:pi')
    expect(parsePodiumHomeId('podium:pi')).toBe('pi')
    expect(parseHomeId(`${CRED}:grok`)).toEqual({ credentialId: CRED, harness: 'grok' })
  })
})

describe('home messages', () => {
  it('a home is made by the home.ensure machine command (POD-8117)', () => {
    expect(MACHINE_COMMAND_KINDS).toContain('home.ensure')
    const body = {
      attemptId: 'signin_1',
      homeId: homeIdFor(CRED, 'claude-code'),
      harness: 'claude-code',
    }
    expect(HomeEnsureCommandBody.parse(body)).toEqual(body)
    expect(ControlMessage.safeParse({ type: 'homeEnsureRequest', requestId: 'r1' }).success).toBe(
      false,
    )
    expect(
      DaemonMessage.safeParse({ type: 'homeEnsureResult', requestId: 'r1', ok: true }).success,
    ).toBe(false)
  })

  it('removals are machine commands (POD-8075)', () => {
    expect(MACHINE_COMMAND_KINDS).toEqual(expect.arrayContaining(['login.remove', 'home.remove']))
    const login = { harness: 'codex', fingerprint: 'fp' }
    expect(LoginRemoveCommandBody.parse(login)).toEqual(login)
    expect(HomeRemoveCommandBody.parse({ homeId: homeIdFor(CRED, 'codex') })).toEqual({
      homeId: homeIdFor(CRED, 'codex'),
    })
    expect(LoginRemoveCommandBody.safeParse({ harness: 'cursor', fingerprint: 'fp' }).success).toBe(
      false,
    )
  })

  it('refuses a harness without homes and a hostile home id', () => {
    expect(
      HomeEnsureCommandBody.safeParse({
        attemptId: 'signin_1',
        homeId: homeIdFor(CRED, 'codex'),
        harness: 'cursor',
      }).success,
    ).toBe(false)
    expect(
      HomeEnsureCommandBody.safeParse({
        attemptId: 'signin_1',
        homeId: '../../etc:codex',
        harness: 'codex',
      }).success,
    ).toBe(false)
  })
})
