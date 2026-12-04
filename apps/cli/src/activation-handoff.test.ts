import { describe, expect, it } from 'vitest'
import { createActivationHandoff } from './activation-handoff'

describe('activation hand-off from a parentless setup process (POD-7924)', () => {
  it('hands a managed install to a detached `podium restart` that replaces this process', async () => {
    const spawned: { sub: string; env: NodeJS.ProcessEnv }[] = []
    const handOff = createActivationHandoff({
      pid: 4242,
      config: () => ({ mode: 'all-in-one', persistence: 'systemd' }),
      spawnRestart: (env) => {
        spawned.push({ sub: 'restart', env })
      },
    })
    expect(await handOff()).toBe('handed-off')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.env.PODIUM_RESTART_AFTER_PID).toBe('4242')
  })

  it('is unavailable when nothing says how this box is supervised', async () => {
    // A container running the binary directly, or the desktop sidecar: absent
    // persistence means "not headless-managed", and a restart would only kill it.
    let spawned = false
    const handOff = createActivationHandoff({
      pid: 4242,
      config: () => ({ mode: 'all-in-one' }),
      spawnRestart: () => {
        spawned = true
      },
    })
    expect(await handOff()).toBe('unavailable')
    expect(spawned).toBe(false)
  })

  it('is unavailable for a mode podium restart refuses', async () => {
    const handOff = createActivationHandoff({
      pid: 1,
      config: () => ({ mode: 'client', persistence: 'systemd' }),
      spawnRestart: () => {
        throw new Error('must not spawn')
      },
    })
    expect(await handOff()).toBe('unavailable')
  })
})
