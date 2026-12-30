import type { MobxPool } from '@podium/client-graph'
import type { liveFixture } from '@podium/client-graph/live-fixture'
import { SANDBOX_IMAGE_HARNESSES } from '@podium/model/browser'

/** Fake the reads only. The settings page uses the real pool, Cloud menu and controls. */
export function cloudSettingsFixture(
  pool: MobxPool,
  live: ReturnType<typeof liveFixture>,
  answers: Record<string, unknown>,
  params: URLSearchParams,
) {
  const populated = params.has('populated')
  const disabled = params.has('unavailable')
  const member = params.get('as') === 'member'
  answers['cloud.capabilities.query'] = {
    enabled: !disabled,
    sizes: disabled ? [] : ['small', 'medium', 'large'],
    sandboxChoices: ['task', 'own', 'parent', 'named'],
    harnesses: SANDBOX_IMAGE_HARNESSES,
    providers: disabled
      ? []
      : [
          {
            id: 'cloudkin',
            name: 'Cloudkin',
            sizes: ['small', 'medium', 'large'],
            state: 'connected',
          },
          { id: 'boat', name: 'boat.dev', sizes: ['small', 'medium'], state: 'at-capacity' },
          { id: 'example', name: 'Example provider', sizes: [], state: 'not-configured' },
        ],
  }
  answers['cloud.settings.query'] = {
    canSetSleepAfter: true,
    githubApp: populated,
    ...(!member && {
      admin: {
        providers: disabled
          ? []
          : params.has('capacity-error')
            ? null
            : [
                { id: 'cloudkin', name: 'Cloudkin', state: 'connected' },
                { id: 'boat', name: 'boat.dev', state: 'at-capacity' },
                { id: 'example', name: 'Example provider', state: 'not-configured' },
              ],
        limits: disabled
          ? null
          : {
              perMember: 6,
              awakePerMember: 3,
              awakePerWorkspace: 12,
              sizes: ['small', 'medium', 'large'],
              awakeHoursPerMonth: 160,
            },
      },
    }),
  }
  const failedSave = params.has('save-failed')
  const unreachable = params.has('unreachable')
  answers['cloud.deletePreview.query'] = {
    tasks: ['Export invoices', 'Review PDF layout'],
    agents: ['Review PDF layout'],
    work: unreachable ? [] : ['invoice-export: 2 commits not pushed, 1 file not committed'],
    current: !unreachable,
    saved: !unreachable && !failedSave,
  }
  answers['credentials.list.query'] = populated
    ? [
        {
          id: 'git',
          label: 'Team projects',
          type: 'git.token',
          identity: { host: 'git.example.com' },
        },
        {
          id: 'old',
          label: 'Archive',
          type: 'git.token',
          identity: { host: 'archive.example.com' },
        },
        { id: 'plan', label: 'ChatGPT', type: 'openai.chatgpt-plan', identity: {} },
        { id: 'key', label: 'API key', type: 'anthropic.api-key', identity: {} },
      ].map((c) => ({
        ...c,
        status: c.id === 'old' ? 'attention' : 'ok',
        homes: [],
        allowedMachines: [],
        access: 'owner',
        sessionCount: 0,
        ownerUserId: 'demo',
      }))
    : []
  if (!populated) return
  const prefs = pool.row('userPreferences', 'demo') as object
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'userPreferences',
        id: 'demo',
        value: {
          ...prefs,
          sandboxes: {
            useMachineGitLogins: true,
            sandbox: 'task',
            bringAgentSetup: params.has('sandbox'),
          },
        } as never,
      },
    ],
  })
  for (const [id, kind] of [
    ['studio', 'pi'],
    ['laptop', 'grok'],
  ] as const) {
    const source = pool.row('machine', id)
    if (!source) continue
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'machine',
          id,
          value: {
            ...source,
            inventory: {
              agents: [{ kind, login: { state: 'in', identity: { fingerprint: 'personal' } } }],
            },
          } as never,
        },
      ],
    })
  }
  const tasks = [
    ['Export invoices', 'awake', 'medium', 'cloudkin', 2, 10],
    ['Search archived orders', 'asleep', 'small', 'boat', 75, 30],
    ['Update invoice totals', 'provisioning', 'large', null, 0, 10],
    ['Rebuild PDF previews', 'failed', 'medium', 'cloudkin', 27, 0],
  ] as const
  tasks.forEach(([title, powerObserved, size, provider, age, sleepAfterMinutes], index) => {
    const id = `box-${index}`
    const issueId = `task-${index}`
    const at = new Date(Date.now() - age * 60_000).toISOString()
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'machine',
          id,
          value: {
            id,
            name: title,
            owned: true,
            use: 'granted',
            sandbox: true,
            loggedOutHarnesses: [],
            cloud: {
              machineId: id,
              purpose: 'sandbox',
              madeForIssueId: issueId,
              provider: failedSave && index === 0 ? 'boat' : provider,
              size,
              powerDesired: powerObserved === 'asleep' ? 'asleep' : 'awake',
              powerObserved,
              failureReason:
                powerObserved === 'failed' ? 'The sandbox could not start. Try again.' : null,
              ...(failedSave &&
                index === 0 && {
                  failureCode: 'save-failed',
                  failureReason:
                    'Its work could not be saved in Podium, so the sandbox was not deleted. Try again, or delete it without saving.',
                }),
              observedAt: at,
              createdAt: at,
              sleepAfterMinutes,
            },
          } as never,
        },
        {
          kind: 'issue',
          id: issueId,
          value: { id: issueId, title, stage: 'in_progress', machineId: id } as never,
        },
      ],
    })
    live.online(id, powerObserved === 'awake')
  })
  pool.apply({
    type: 'update',
    rows: [
      {
        kind: 'issue',
        id: 'review',
        value: {
          id: 'review',
          title: 'Review PDF layout',
          stage: 'in_progress',
          machineId: 'box-0',
        } as never,
      },
      {
        kind: 'session',
        id: 'agent',
        value: {
          sessionId: 'agent',
          name: 'Review PDF layout',
          machineId: 'box-0',
          issueId: 'task-0',
          createdAt: new Date().toISOString(),
          status: 'live',
          agentKind: 'codex',
        } as never,
      },
    ],
  })
}
