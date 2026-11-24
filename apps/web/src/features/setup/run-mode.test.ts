import { describe, expect, it } from 'vitest'
import { runModeChoice, runModeCopy } from './run-mode'

const both = { chatDriverId: 'claude-sdk', chatSignedOut: false, cliAvailable: true }

describe('runModeChoice', () => {
  it('defaults to Chat on the first headless driver when both ways exist', () => {
    expect(runModeChoice({ ...both, picked: undefined })).toEqual({
      offered: true,
      mode: 'chat',
      chatBlocked: undefined,
      unavailable: false,
      driverId: 'claude-sdk',
    })
  })

  it('starts the terminal default when CLI is picked', () => {
    expect(runModeChoice({ ...both, picked: 'cli' })).toMatchObject({
      offered: true,
      mode: 'cli',
      driverId: undefined,
    })
  })

  it('hides the menu for a harness with no headless driver', () => {
    expect(
      runModeChoice({
        chatDriverId: undefined,
        chatSignedOut: false,
        cliAvailable: true,
        picked: undefined,
      }),
    ).toEqual({
      offered: false,
      mode: 'cli',
      chatBlocked: undefined,
      unavailable: false,
      driverId: undefined,
    })
  })

  it('hides the menu and stays on Chat when there is no terminal driver', () => {
    expect(runModeChoice({ ...both, cliAvailable: false, picked: 'cli' })).toMatchObject({
      offered: false,
      mode: 'chat',
      driverId: 'claude-sdk',
    })
  })

  it('falls back to CLI and blocks Chat while the harness is signed out', () => {
    expect(runModeChoice({ ...both, chatSignedOut: true, picked: undefined })).toEqual({
      offered: true,
      mode: 'cli',
      chatBlocked: 'signed-out',
      unavailable: false,
      driverId: undefined,
    })
  })

  it('refuses a picked Chat whose driver went away instead of starting the CLI', () => {
    expect(
      runModeChoice({
        chatDriverId: undefined,
        chatSignedOut: false,
        cliAvailable: true,
        picked: 'chat',
      }),
    ).toEqual({
      offered: true,
      mode: 'chat',
      chatBlocked: 'missing',
      unavailable: true,
      driverId: undefined,
    })
  })
})

describe('runModeCopy', () => {
  it('names the harness and the machine', () => {
    const copy = runModeCopy('Claude Code', 'devbox')
    expect(copy.heading).toBe('Run Claude Code as')
    expect(copy.chat.badge).toBe('Recommended')
    expect(copy.chat.blocked['signed-out']).toContain('Claude Code on devbox')
    expect(copy.cli.description).toContain('Claude Code’s own terminal app')
  })
})
