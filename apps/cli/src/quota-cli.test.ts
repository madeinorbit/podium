import { asMachineId, type MachineQuotaWire } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  QuotaCliError,
  type QuotaClient,
  quotaHelpText,
  renderQuota,
  runQuotaCli,
} from './quota-cli'

const NOW = Date.parse('2026-07-29T10:00:00.000Z')

const machines: MachineQuotaWire[] = [
  {
    machineId: asMachineId('m1'),
    machineName: 'workstation',
    hostname: 'devbox',
    reportedAt: '2026-07-29T09:00:00.000Z',
    agents: [
      {
        agent: 'antigravity',
        status: 'ok',
        account: { email: 'person@example.com' },
        fetchedAt: '2026-07-29T09:59:00.000Z',
        credits: { remaining: 1250 },
        windows: [
          {
            key: 'gemini-5h',
            label: 'Gemini Models · 5-hour',
            pool: 'Gemini Models',
            usedPercent: 100,
            resetsAt: '2026-07-29T12:15:00.000Z',
            windowMinutes: 300,
          },
          {
            key: '3p-5h',
            label: 'Claude and GPT models · 5-hour',
            pool: 'Claude and GPT models',
            usedPercent: 20,
            resetsAt: '2026-07-29T12:15:00.000Z',
            windowMinutes: 300,
          },
        ],
      },
      {
        agent: 'claude-code',
        status: 'ok',
        account: { email: 'claude@example.com', plan: 'max' },
        fetchedAt: '2026-07-29T09:59:00.000Z',
        windows: [
          {
            key: '5h',
            label: '5-hour',
            usedPercent: 42.5,
            resetsAt: '2026-07-29T12:15:00.000Z',
            windowMinutes: 300,
          },
          {
            key: 'weekly:model:opus',
            label: 'Weekly Opus',
            usedPercent: 90,
            resetsAt: '2026-07-31T10:00:00.000Z',
            windowMinutes: 10_080,
            scopeModel: 'Opus',
          },
        ],
      },
      {
        agent: 'codex',
        status: 'unauthenticated',
        windows: [],
        fetchedAt: '2026-07-29T09:59:00.000Z',
      },
      {
        agent: 'grok',
        status: 'error',
        account: { email: 'grok@example.com' },
        windows: [],
        error: 'billing endpoint 503',
        fetchedAt: '2026-07-29T09:59:00.000Z',
      },
    ],
  },
]

function client(result: MachineQuotaWire[] = machines): QuotaClient {
  return { quota: { summary: { query: vi.fn(async () => result) } } }
}

describe('podium quota', () => {
  it('renders every reported harness with account, window, remaining, reset, and status detail', async () => {
    const output = await runQuotaCli([], client(), NOW)

    expect(output).toContain('workstation (devbox)')
    expect(output).toContain('Reported 2026-07-29T09:00:00.000Z')
    expect(output).toContain('Antigravity (person@example.com)')
    expect(output).toContain('Gemini Models · 5-hour: 100% used · 0% left')
    expect(output).toContain('Claude and GPT models · 5-hour: 20% used · 80% left')
    expect(output.match(/AI credits: 1250 remaining/gu)).toHaveLength(1)
    expect(output).toContain('Claude (max · claude@example.com)')
    expect(output).toContain(
      '5-hour: 42.5% used · 57.5% left · resets 2026-07-29T12:15:00.000Z (in 2h 15m)',
    )
    expect(output).toContain(
      'Weekly Opus (Opus): 90% used · 10% left · resets 2026-07-31T10:00:00.000Z (in 2d 0h)',
    )
    expect(output).toContain('Codex — not signed in')
    expect(output).toContain('Grok (grok@example.com) — billing endpoint 503')
  })

  it('returns the exact panel payload under data with --json', async () => {
    const output = await runQuotaCli(['--json'], client(), NOW)
    expect(JSON.parse(output)).toEqual({ command: 'quota', ok: true, data: machines })
  })

  it('explains a machine fleet with no saved readings', () => {
    expect(renderQuota([], NOW)).toBe('No machines have reported usage limits.')
  })

  it('renders help without querying quota', async () => {
    const c = client()
    expect(await runQuotaCli(['--help'], c, NOW)).toBe(quotaHelpText())
    expect(c.quota.summary.query).not.toHaveBeenCalled()
  })

  it('rejects unexpected arguments and flags', async () => {
    await expect(runQuotaCli(['refresh'], client(), NOW)).rejects.toThrow(QuotaCliError)
    await expect(runQuotaCli(['--wat'], client(), NOW)).rejects.toThrow("unknown option '--wat'")
  })
})
