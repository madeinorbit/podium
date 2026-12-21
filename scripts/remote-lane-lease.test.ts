import { type ChildProcess, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const scratch: string[] = []
const runners: ChildProcess[] = []

afterEach(() => {
  for (const runner of runners.splice(0)) {
    try {
      if (runner.pid) process.kill(-runner.pid, 'SIGKILL')
    } catch {}
  }
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

function fixture(options: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-lane-lease-'))
  scratch.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const cli = join(bin, 'podium')
  // A stateful CLI double: release may fail before mutation, lose its reply
  // after mutation, hang, or grant the next waiter. No real session or lease.
  writeFileSync(
    cli,
    `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$2" >> "$LEASE_FIXTURE/calls"
state=$(cat "$LEASE_FIXTURE/state")
case "$2" in
  acquire)
    case "$state" in
      held) echo "already held: renewed '$3'" ;;
      waiting) echo "queued for '$3'"; exit 3 ;;
      *) echo held > "$LEASE_FIXTURE/state"; echo "acquired '$3'" ;;
    esac ;;
  renew)
    if [ "\${BLOCK_RENEW:-0}" = 1 ]; then
      trap 'printf "renew-stopped\\n" >> "$LEASE_FIXTURE/calls"; exit 0' TERM
      echo "$$" > "$LEASE_FIXTURE/renew-cli"
      sleep 30 &
      nap=$!
      trap 'kill "$nap" 2>/dev/null || true; wait "$nap" 2>/dev/null || true; printf "renew-stopped\\n" >> "$LEASE_FIXTURE/calls"; exit 0' TERM
      wait "$nap"
    fi ;;
  cancel)
    if [ "\${CANCEL_FAIL:-0}" = 1 ]; then echo 'agent relay timed out' >&2; exit 1; fi
    if [ "\${LATE_GRANT:-0}" = 1 ]; then echo held > "$LEASE_FIXTURE/state"; state=held; fi
    if [ "$state" = waiting ]; then echo none > "$LEASE_FIXTURE/state"; echo 'left the queue'; exit 0; fi
    echo "not queued for lock '$3'" >&2; exit 1 ;;
  release)
    attempt=0
    if [ -f "$LEASE_FIXTURE/attempts" ]; then attempt=$(cat "$LEASE_FIXTURE/attempts"); fi
    attempt=$((attempt + 1))
    echo "$attempt" > "$LEASE_FIXTURE/attempts"
    case "$state" in
      none) echo "lock '$3' is not held" >&2; exit 1 ;;
      other|waiting) echo "lock '$3' is held by another-session, not by you — cannot release" >&2; exit 1 ;;
    esac
    if [ "$attempt" -le "\${HANG_RELEASES:-0}" ]; then exec sleep 30; fi
    if [ "$attempt" -le "\${FAIL_RELEASES:-0}" ]; then echo 'agent relay timed out' >&2; exit 1; fi
    echo "\${NEXT_HOLDER:-none}" > "$LEASE_FIXTURE/state"
    if [ "\${LOST_REPLY:-0}" = 1 ]; then echo 'agent relay timed out' >&2; exit 1; fi
    echo "released '$3'" ;;
esac
`,
  )
  chmodSync(cli, 0o755)
  writeFileSync(join(dir, 'state'), options.INITIAL_STATE ?? 'none')
  const driver = join(dir, 'run.sh')
  writeFileSync(
    driver,
    `#!/usr/bin/env bash
set -euo pipefail
source "$LEASE_HELPER"
lane_lease_arm test:example-agents 30m --repoPath /srv/repo
if [ "\${WAITING:-0}" = 1 ]; then
  exit "\${PAYLOAD_STATUS:-2}"
fi
out=$(podium lock acquire test:example-agents --repoPath /srv/repo)
case "$out" in *renewed*) lane_lease_disarm; exit 2 ;; esac
lane_lease_start_renewer
echo "$lane_lease_renewer" > "$LEASE_FIXTURE/renewer"
if [ "\${WAIT_FOR_SIGNAL:-0}" = 1 ]; then
  echo ready > "$LEASE_FIXTURE/ready"
  read -r ignored
fi
if [ "\${BLOCK_RENEW:-0}" = 1 ]; then
  for ((i=0; i<500; i++)); do
    [ ! -f "$LEASE_FIXTURE/renew-cli" ] || break
    sleep 0.01
  done
  test -f "$LEASE_FIXTURE/renew-cli"
fi
exit "\${PAYLOAD_STATUS:-0}"
`,
  )
  return {
    dir,
    driver,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      LEASE_HELPER: join(import.meta.dirname, 'remote-lane-lease.sh'),
      LEASE_FIXTURE: dir,
      LANE_LOCK_TIMEOUT: '2',
      LANE_CLEANUP_RETRY_DELAY: '0',
      LANE_RENEW_INTERVAL: '300',
      ...options,
    },
    state: () => readFileSync(join(dir, 'state'), 'utf8').trim(),
    calls: () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n'),
  }
}

function start(test: ReturnType<typeof fixture>, script = test.driver) {
  const runner = spawn('bash', [script], { env: test.env, detached: true })
  runners.push(runner)
  let stderr = ''
  runner.stdout.resume()
  runner.stderr.on('data', (data) => {
    stderr += data
  })
  const exited = new Promise<{ code: number | null; signal: string | null; stderr: string }>(
    (resolve, reject) => {
      runner.once('error', reject)
      let settled = false
      let afterExit: ReturnType<typeof setTimeout> | undefined
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return
        settled = true
        clearTimeout(afterExit)
        resolve({ code, signal, stderr })
      }
      // A background child that briefly outlives the runner (a reaped renewer's sleep) can
      // hold the inherited stderr pipe open after the runner has exited. The runner's exit is
      // the fact under test; give stderr a moment to drain, then stop waiting for close.
      runner.once('exit', (code, signal) => {
        afterExit = setTimeout(() => finish(code, signal), 250)
      })
      runner.once('close', finish)
    },
  )
  return { runner, exited }
}

async function untilFile(path: string) {
  const deadline = Date.now() + 5_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`runner did not create ${path}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.skipIf(process.platform !== 'linux')('VM runner lease cleanup', () => {
  it.each([0, 37])('the old trap silently strands a lease after payload rc=%s', async (code) => {
    const test = fixture({ FAIL_RELEASES: '1' })
    const old = join(test.dir, 'old.sh')
    writeFileSync(
      old,
      `#!/usr/bin/env bash
set -euo pipefail
podium lock acquire test:example-agents >/dev/null
(while sleep 300; do podium lock renew test:example-agents >/dev/null 2>&1 || true; done) >/dev/null 2>&1 </dev/null &
RENEWER=$!
trap 'pkill -P $RENEWER 2>/dev/null || true; kill $RENEWER 2>/dev/null || true; podium lock release test:example-agents >/dev/null 2>&1 || true' EXIT
exit ${code}
`,
    )
    const result = await start(test, old).exited
    expect(result).toMatchObject({ code, signal: null, stderr: '' })
    expect(test.state()).toBe('held')
    expect(test.calls()).toEqual(['acquire', 'release'])
  })

  it.each([0, 37, 124])('releases after payload rc=%s and reaps the renewer', async (code) => {
    const test = fixture({ PAYLOAD_STATUS: String(code) })
    const result = await start(test).exited
    expect(result).toMatchObject({ code, signal: null })
    expect(test.state()).toBe('none')
    expect(test.calls()).toEqual(['acquire', 'release'])
    expect(alive(Number(readFileSync(join(test.dir, 'renewer'), 'utf8')))).toBe(false)
  })

  it.each([0, 37])('retries failed release without losing payload rc=%s', async (code) => {
    const test = fixture({ FAIL_RELEASES: '2', PAYLOAD_STATUS: String(code) })
    expect(await start(test).exited).toMatchObject({ code, signal: null })
    expect(test.state()).toBe('none')
    expect(test.calls()).toEqual(['acquire', 'release', 'release', 'release'])
  })

  it('bounds a hung release attempt and retries it', async () => {
    const test = fixture({ HANG_RELEASES: '1', LANE_LOCK_TIMEOUT: '0.1' })
    expect(await start(test).exited).toMatchObject({ code: 0, signal: null })
    expect(test.state()).toBe('none')
    expect(test.calls()).toEqual(['acquire', 'release', 'release'])
  })

  it.each(['none', 'other'])('confirms a lost release reply with next holder %s', async (next) => {
    const test = fixture({ LOST_REPLY: '1', NEXT_HOLDER: next })
    const result = await start(test).exited
    expect(result).toMatchObject({ code: 0, signal: null })
    expect(result.stderr).toContain('lease no longer held by this run')
    expect(test.state()).toBe(next)
    expect(test.calls()).toEqual(['acquire', 'release', 'release'])
  })

  it.each([
    [0, 1],
    [37, 37],
  ])('reports exhausted cleanup after payload rc=%s as rc=%s', async (payload, code) => {
    const test = fixture({ FAIL_RELEASES: '3', PAYLOAD_STATUS: String(payload) })
    const result = await start(test).exited
    expect(result).toMatchObject({ code, signal: null })
    expect(result.stderr).toContain('CLEANUP FAILED')
    expect(test.state()).toBe('held')
    expect(test.calls()).toEqual(['acquire', 'release', 'release', 'release'])
  })

  it.each([
    ['SIGHUP', 129],
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('releases on %s and preserves its conventional status', async (signal, code) => {
    const test = fixture({ WAIT_FOR_SIGNAL: '1' })
    const { runner, exited } = start(test)
    await untilFile(join(test.dir, 'ready'))
    runner.kill(signal)
    expect(await exited).toMatchObject({ code, signal: null })
    expect(test.state()).toBe('none')
    expect(test.calls()).toEqual(['acquire', 'release'])
  })

  it('stops an in-flight renewal before releasing', async () => {
    const test = fixture({ BLOCK_RENEW: '1', LANE_RENEW_INTERVAL: '0.01' })
    expect(await start(test).exited).toMatchObject({ code: 0, signal: null })
    expect(test.state()).toBe('none')
    expect(test.calls()).toEqual(['acquire', 'renew', 'renew-stopped', 'release'])
    expect(alive(Number(readFileSync(join(test.dir, 'renew-cli'), 'utf8')))).toBe(false)
  })

  it('leaves a timed-out wait queue', async () => {
    const test = fixture({ WAITING: '1', INITIAL_STATE: 'waiting' })
    expect(await start(test).exited).toMatchObject({ code: 2, signal: null })
    expect(test.state()).toBe('none')
    expect(test.calls()).toEqual(['cancel'])
  })

  it('releases a grant that races queue cancellation', async () => {
    const test = fixture({ WAITING: '1', INITIAL_STATE: 'waiting', LATE_GRANT: '1' })
    expect(await start(test).exited).toMatchObject({ code: 2, signal: null })
    expect(test.state()).toBe('none')
    expect(test.calls()).toEqual(['cancel', 'release'])
  })

  it('does not mistake an uncancelled waiter for a released lease', async () => {
    const test = fixture({ WAITING: '1', INITIAL_STATE: 'waiting', CANCEL_FAIL: '1' })
    const result = await start(test).exited
    expect(result).toMatchObject({ code: 2, signal: null })
    expect(result.stderr).toContain('CLEANUP FAILED')
    expect(test.state()).toBe('waiting')
    expect(test.calls()).toEqual(['cancel', 'release', 'cancel', 'release', 'cancel', 'release'])
  })

  it('preserves the lease when refusing an already-held run', async () => {
    const test = fixture({ INITIAL_STATE: 'held' })
    expect(await start(test).exited).toMatchObject({ code: 2, signal: null })
    expect(test.state()).toBe('held')
    expect(test.calls()).toEqual(['acquire'])
  })
})
