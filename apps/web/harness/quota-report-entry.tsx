/** Saved quota in the shipping panel, including a reading whose machine is offline. */
import { groupQuotaByAccount } from '@podium/client-core/values'
import { BUNDLED_DESCRIPTORS } from '@podium/harness/browser'
import { asMachineId } from '@podium/model'
import { createRoot } from 'react-dom/client'
import { QuotaPanel } from '@/features/machines/QuotaPanel'
import '@/index.css'
import '@/styles.css'

const now = Date.now()
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.toggle(
  'dark',
  new URLSearchParams(location.search).get('theme') !== 'light',
)
const cases = [
  {
    name: 'Workstation',
    label: 'Machine offline · saved reading after server restart',
    age: 2 * 3600000 + 5 * 60000,
    used: 42,
  },
  { name: 'Cloud runner', label: 'New changed reading', age: 0, used: 28 },
]
createRoot(document.getElementById('root')!).render(
  <main
    style={{
      display: 'flex',
      gap: 32,
      padding: 48,
      minHeight: '100vh',
      background: 'var(--background)',
      color: 'var(--foreground)',
    }}
  >
    {cases.map((item) => (
      <section key={item.name} style={{ width: 380 }}>
        <p style={{ fontSize: 13, marginBottom: 16 }}>{item.label}</p>
        <div
          className="health-popover health-popover-quota"
          style={{ position: 'static', width: '100%' }}
        >
          <QuotaPanel
            now={now}
            descriptors={BUNDLED_DESCRIPTORS}
            groups={groupQuotaByAccount([
              {
                machineId: asMachineId(item.name),
                machineName: item.name,
                hostname: 'example-host',
                reportedAt: new Date(now - item.age).toISOString(),
                agents: [
                  {
                    agent: 'codex',
                    status: 'ok',
                    account: { email: 'person@example.com', plan: 'Plus' },
                    fetchedAt: new Date(now - item.age).toISOString(),
                    windows: [
                      {
                        key: '5h',
                        label: '5-hour',
                        usedPercent: item.used,
                        resetsAt: new Date(now + 3 * 3600000).toISOString(),
                        windowMinutes: 300,
                      },
                    ],
                  },
                ],
              },
            ])}
          />
        </div>
      </section>
    ))}
  </main>,
)
