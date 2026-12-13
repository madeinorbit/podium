import { testBoundCommand } from '@podium/harness/driver/testing'
import { describe, expect, it } from 'vitest'
import { defaultRunChild } from './harness-child'

describe('harness child process boundary', () => {
  it('defaultRunChild delivers stdin then EOF, enforces timeout and cap', async () => {
    // Real child, no harness binary: node echoes stdin only after EOF, so a
    // missing .end() would hang until the kill budget instead of answering.
    const echo = await defaultRunChild(
      testBoundCommand(process.execPath, [
        '-e',
        `let d='';process.stdin.on('data',c=>{d+=c}).on('end',()=>process.stdout.write('got:'+d))`,
      ]),
      { timeout: 10_000, maxBuffer: 1024 * 1024, env: process.env },
      'hello-stdin',
    )
    expect(echo.stdout).toBe('got:hello-stdin')
    // Kill budget is enforced: a child that outlives it fails, never hangs.
    await expect(
      defaultRunChild(
        testBoundCommand(process.execPath, ['-e', 'setTimeout(()=>{},5000)']),
        { timeout: 200, maxBuffer: 1024 * 1024, env: process.env },
        '',
      ),
    ).rejects.toThrow()
    // Output cap is enforced: 5MiB through a 1KiB cap fails, never truncates.
    await expect(
      defaultRunChild(
        testBoundCommand(process.execPath, ['-e', `process.stdout.write('x'.repeat(5*1024*1024))`]),
        { timeout: 10_000, maxBuffer: 1024, env: process.env },
        '',
      ),
    ).rejects.toThrow(/maxBuffer/i)
  })
})
