/** Packaged parent/server/worker proof. Run after package:headless with
 * PODIUM_E2E_HANDOFF_BUNDLE=dist-bun/headless/podium through test:file.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { asMachineId, asUserId, type SessionId } from '@podium/model'
import { killHostSession } from '@podium/process/durable'
import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
import { durableSessionLabel } from '@podium/runtime/instance'
import { encodeJoin } from '@podium/runtime/join'
import { prepareSetupEnrollment } from '@podium/runtime/setup-enrollment'
import { installSecretsAt, readOrCreateUpdateSigningKey } from '@podium/runtime/update-signing-key'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import { afterAll, expect, it } from 'vitest'
import type { AppRouter } from '../../apps/server/src/router'
import { completePreauthorizedSetup } from '../../apps/server/src/setup-enrollment'
import { openTestStore } from '../../apps/server/src/test-support/open-test-store'
import {
  cookieOf,
  httpsFacts,
  openTestIdentity,
} from '../../apps/server/src/test-support/test-identity'
import { FAKE_CLAUDE_SOURCE } from './delivery/fake-claude'
import { freePort, waitFor } from './delivery/world'
import { HandoffTerminalBrowser } from './handoff-terminal-browser'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'

const ISOLATION_PORT = 9947
process.env.PODIUM_DEVELOPMENT = '1'
const harness = applyHarnessEnv(ISOLATION_PORT)
afterAll(() => reapHarnessSessions(ISOLATION_PORT))
const bundle = process.env.PODIUM_E2E_HANDOFF_BUNDLE
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

it.skipIf(!bundle)(
  'keeps original-tab native input after a packaged worker-to-server menu handoff',
  async () => {
    if (!bundle) throw new Error('PODIUM_E2E_HANDOFF_BUNDLE is required')
    const executable = resolve(bundle)
    const root = mkdtempSync(join(harness.base, 'pkg-'))
    const homes = [join(root, 'server'), join(root, 'worker')] as const
    const stateDirs = [join(homes[0], 'state'), join(homes[1], 'state')] as const
    const hookPorts = [await freePort(), await freePort()]
    const relayPorts = [await freePort(), await freePort()]
    const port = await freePort()
    const origin = `http://127.0.0.1:${port}`
    const vaultKeyFile = join(root, 'vault.key')
    const children: ChildProcess[] = []
    let browser: HandoffTerminalBrowser | undefined
    let sessionId: SessionId | undefined
    let createdIssue: unknown
    let cookie = ''
    const logs: string[] = []
    for (const index of [0, 1] as const) {
      const home = homes[index]
      mkdirSync(join(home, 'bin'), { recursive: true })
      mkdirSync(join(home, 'records'))
      mkdirSync(join(home, 'state'))
      writeFileSync(join(home, 'fake-claude.cjs'), FAKE_CLAUDE_SOURCE)
      writeFileSync(
        join(home, 'bin', 'claude'),
        [
          '#!/bin/sh',
          'if [ "$1" = auth ] && [ "$2" = status ]; then',
          `  printf '%s\\n' '{"loggedIn":true,"authMethod":"claude.ai","email":"person@example.com"}'`,
          '  exit 0',
          'fi',
          `export PODIUM_TEST_DELIVERY_DIR='${join(home, 'records')}'`,
          `export PODIUM_TEST_DELIVERY_HOOK_PORT='${hookPorts[index]}'`,
          `export PODIUM_TEST_DELIVERY_HOME='${home}'`,
          `exec '${process.execPath}' '${join(home, 'fake-claude.cjs')}' "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      )
    }
    const env = (index: 0 | 1): NodeJS.ProcessEnv => ({
      PATH: `${join(homes[index], 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      HOME: homes[index],
      USER: 'fixture',
      SHELL: '/bin/bash',
      PODIUM_STATE_DIR: stateDirs[index],
      PODIUM_VAULT_KEY_FILE: vaultKeyFile,
      PODIUM_AGENT_HOME: homes[index],
      PODIUM_HOME: resolve(executable, '..'),
      ABDUCO_SOCKET_DIR: join(root, index === 0 ? 's-sock' : 'w-sock'),
      PODIUM_HOST_SOCKET_DIR: join(root, index === 0 ? 's-host' : 'w-host'),
      PODIUM_HOST: '127.0.0.1',
      PODIUM_PORT: String(port),
      PODIUM_HOOK_PORT: String(hookPorts[index]),
      PODIUM_AGENT_RELAY_PORT: String(relayPorts[index]),
      PODIUM_DEVELOPMENT: '1',
      PODIUM_NO_RELAY: '1',
      PODIUM_NO_SCOPE: '1',
      PODIUM_UPDATE_FEED_POLLING: 'off',
      PODIUM_LOGGING_MODE: 'foreground',
      PODIUM_LOG: 'server:sessions:terminal=debug,server:sessions=debug',
      PODIUM_TEST_DELIVERY_DIR: join(homes[index], 'records'),
      PODIUM_TEST_DELIVERY_HOOK_PORT: String(hookPorts[index]),
      PODIUM_TEST_DELIVERY_HOME: homes[index],
    })
    const start = (index: 0 | 1, args: string[]): ChildProcess => {
      const child = spawn(executable, args, {
        cwd: root,
        env: env(index),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      children.push(child)
      child.stdout?.on('data', (data) => logs.push(String(data)))
      child.stderr?.on('data', (data) => logs.push(String(data)))
      return child
    }
    const api = () =>
      createTRPCClient<AppRouter>({
        links: [
          httpBatchLink({ url: `${origin}/trpc`, headers: { ...TRPC_REQUEST_HEADERS, cookie } }),
        ],
      })
    const records = (
      index: 0 | 1,
    ): Array<{ t: string; pid: number; prompt?: string; event?: string; status?: number }> => {
      const path = join(homes[index], 'records', `${sessionId}.jsonl`)
      return existsSync(path)
        ? readFileSync(path, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const { t, pid, prompt, event, status, nativeId, at } = JSON.parse(line)
              return { t, pid, prompt, event, status, nativeId, at }
            })
        : []
    }
    try {
      const request = prepareSetupEnrollment(true, true, stateDirs[0])
      const targetId = asMachineId(request.machineId)
      const store = await openTestStore(join(stateDirs[0], 'podium.db'), targetId, {
        vaultKeyFile,
      })
      try {
        const identity = await openTestIdentity(store)
        const installation = await store.secrets.installationIdentity()
        readOrCreateUpdateSigningKey(stateDirs[0], {
          allowCreate: true,
          secrets: installSecretsAt(vaultKeyFile),
        })
        await completePreauthorizedSetup(
          store,
          identity.credentials,
          installation.installationId,
          request,
        )
        const owner = (await store.users.list()).find((member) => member.role === 'admin')
        if (!owner) throw new Error('fixture setup created no admin')
        await identity.credentials.setEmail(asUserId(owner.id), 'person@example.com')
        await identity.credentials.setPassword(asUserId(owner.id), 'packaged-fixture-password')
        cookie = cookieOf(
          await identity.signIn(
            { email: 'person@example.com', password: 'packaged-fixture-password' },
            { ...httpsFacts(), scheme: 'http', sameMachine: true },
          ),
        )
        const settings = await store.settings.getSettings()
        await store.settings.setSettings({
          ...settings,
          experimental: { ...settings.experimental, 'session-handoff': true },
        })
        await store.machines.renameMachine(targetId, 'handoff-server')
      } finally {
        await store.close()
      }
      writeFileSync(
        join(stateDirs[0], 'config.json'),
        JSON.stringify({
          mode: 'all-in-one',
          features: { 'podium-development': true, 'session-handoff': true },
        }),
      )
      start(0, ['parent', '--takeover'])
      await waitFor(
        async () => {
          try {
            return (await api().machines.list.query()).some(
              (machine) => machine.id === targetId && machine.online,
            )
          } catch {
            return false
          }
        },
        60_000,
        'packaged server and local daemon',
        () => logs.join('').slice(-8000),
      )
      const pairing = await api().machines.pairingCode.mutate()
      const worker = start(1, [
        'setup',
        '--join',
        encodeJoin({ v: 1, serverUrl: origin.replace('http:', 'ws:'), pairCode: pairing.code }),
        '--persist',
        'detached',
      ])
      await new Promise<void>((done, fail) => {
        worker.once('exit', (code) =>
          code === 0 ? done() : fail(new Error(logs.join('').slice(-8000))),
        )
      })
      let sourceId = targetId
      await waitFor(
        async () => {
          const source = (await api().machines.list.query()).find(
            (machine) => machine.id !== targetId && machine.online,
          )
          if (source) sourceId = asMachineId(source.id)
          return source !== undefined
        },
        60_000,
        'packaged joined worker',
        () => logs.join('').slice(-8000),
      )
      const repos = [join(homes[0], 'repo'), join(homes[1], 'repo')] as const
      mkdirSync(repos[0])
      git(repos[0], 'init', '-q', '-b', 'main')
      git(repos[0], 'config', 'user.name', 'Fixture')
      git(repos[0], 'config', 'user.email', 'person@example.com')
      writeFileSync(join(repos[0], 'tracked.txt'), 'base\n')
      git(repos[0], 'add', '.')
      git(repos[0], 'commit', '-qm', 'base')
      git(root, 'clone', '-q', '--no-local', repos[0], repos[1])
      for (const repo of repos)
        git(
          repo,
          'remote',
          ...(repo === repos[0] ? ['add', 'origin'] : ['set-url', 'origin']),
          'https://example.com/team/shared.git',
        )
      await api().repos.add.mutate({ path: repos[0], machineId: targetId })
      await api().repos.add.mutate({ path: repos[1], machineId: sourceId })
      const issue = await api().issues.create.mutate({
        repoPath: repos[1],
        machineId: sourceId,
        title: 'QA shared transfer',
        startNow: true,
        defaultAgent: 'claude-code',
      })
      createdIssue = issue
      await waitFor(
        async () => {
          const session = (await api().sessions.list.query()).find(
            (session) => session.issueId === issue.id && session.status === 'live',
          )
          sessionId = session?.sessionId
          return session !== undefined && records(1).some((entry) => entry.t === 'boot')
        },
        45_000,
        'source worktree session',
        () => logs.join('').slice(-8000),
      )
      if (!sessionId) throw new Error('fixture source has no session')
      browser = await HandoffTerminalBrowser.open(origin, sessionId, cookie)
      await browser.type('Packaged source marker')
      await waitFor(
        () =>
          records(1).some(
            (entry) => entry.t === 'submit' && entry.prompt === 'Packaged source marker',
          ),
        10_000,
        'source native submit',
      )
      await waitFor(
        async () =>
          (await api().sessions.list.query()).some(
            (session) =>
              session.sessionId === sessionId &&
              session.agentState?.phase === 'idle' &&
              !!session.resume,
          ) &&
          records(1).some(
            (entry) => entry.t === 'hook' && entry.event === 'Stop' && entry.status === 200,
          ),
        15_000,
        'source completed turn',
      )
      await browser.snapshot('packaged-source', undefined)
      await browser.handoff('handoff-server')
      await waitFor(
        async () =>
          (await api().sessions.list.query()).some(
            (session) =>
              session.sessionId === sessionId &&
              session.machineId === targetId &&
              session.status === 'live',
          ) && records(0).some((entry) => entry.t === 'boot'),
        60_000,
        'packaged handoff complete',
      )
      await browser.snapshot('packaged-target-before-input', { records: records(0) })
      await browser.type('Packaged destination marker')
      const received = await waitFor(
        () =>
          records(0).some(
            (entry) => entry.t === 'submit' && entry.prompt === 'Packaged destination marker',
          ),
        10_000,
        'original-tab packaged target input',
      ).then(
        () => true,
        () => false,
      )
      await browser.snapshot('packaged-target-after-input', { records: records(0) })
      if (!received) {
        await browser.freshPrompt('Fresh packaged destination marker')
        await waitFor(
          () =>
            records(0).some(
              (entry) =>
                entry.t === 'submit' && entry.prompt === 'Fresh packaged destination marker',
            ),
          10_000,
          'fresh-tab packaged target input',
        )
        await browser.snapshot('packaged-fresh-tab', { records: records(0) })
      }
      expect(received).toBe(true)
    } finally {
      await browser?.close()
      const evidence = process.env.PODIUM_E2E_HANDOFF_EVIDENCE
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        const sessions = await api()
          .sessions.list.query()
          .catch((error) => ({ error: String(error) }))
        const operations = await api()
          .operations.history.query({ limit: 5 })
          .catch((error) => ({ error: String(error) }))
        writeFileSync(
          join(evidence, 'packaged-state.json'),
          JSON.stringify({ issue: createdIssue, sessions, operations }, null, 2),
        )
      }
      for (const index of [1, 0] as const) {
        const child = start(index, ['stop'])
        await new Promise<void>((done) => child.once('exit', () => done()))
      }
      for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
      for (const index of [0, 1] as const) {
        if (sessionId)
          await killHostSession(durableSessionLabel(sessionId), undefined, env(index)).catch(
            () => {},
          )
        for (const record of records(index)) {
          try {
            process.kill(record.pid, 'SIGKILL')
          } catch {}
        }
      }
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        for (const [index, dir] of stateDirs.entries()) {
          const logDir = join(dir, 'logs')
          if (!existsSync(logDir)) continue
          for (const name of readdirSync(logDir)) {
            if (!name.endsWith('.log') && !name.endsWith('.ndjson')) continue
            writeFileSync(join(evidence, `${index}-${name}`), readFileSync(join(logDir, name)))
          }
        }
        writeFileSync(join(evidence, 'packaged-process.log'), logs.join(''))
        writeFileSync(join(evidence, 'packaged-root.txt'), root)
      }
    }
  },
  240_000,
)
