import { useContext, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { CloudContext } from '@/features/machines/cloud-place'
import { useSettingsTrpc } from '../stable-access'
import { SwitchRow } from './shared'

export function SandboxSetup({
  enabled,
  onChange,
}: {
  enabled: boolean
  onChange: (value: boolean) => void
}) {
  const { capabilities } = useContext(CloudContext)
  if (!enabled && !capabilities?.enabled) return null
  return (
    <>
      <SwitchRow
        setting="roles.coding.bringSandboxSetup"
        label="Bring my agent setup to my sandboxes"
        description="Keep an encrypted copy in this workspace for when your computer is offline. Turning this off stops updates and removes the saved copy. Files already in sandboxes stay there."
        value={enabled}
        onChange={onChange}
      />
      <div className="settings-list-note">
        <details>
          <summary className="settings-label cursor-pointer">What goes to a sandbox</summary>
          <ul className="settings-prose mt-2 list-disc space-y-1 pl-5">
            <li>Home instructions, including AGENTS.md and CLAUDE.md</li>
            <li>Markdown skills, agents, rules and commands, including those in plugins</li>
            <li>Selected preferences such as model, reasoning effort and theme</li>
            <li>Simple HTTPS MCP connections without embedded secrets</li>
          </ul>
          <p className="settings-prose mt-2">
            Podium skips hooks, local startup commands, executable plugins, files with detected
            secrets and files over 128 KiB. Each copy holds up to 512 files or 2 MiB.
          </p>
        </details>
        {enabled && <SetupReport />}
      </div>
    </>
  )
}

/** A private request answer, refreshed on open, focus and explicit request. */
function SetupReport() {
  const trpc = useSettingsTrpc()
  type Report = Awaited<ReturnType<typeof trpc.cloud.agentSetup.query>>
  const [report, setReport] = useState<Report | 'error'>()
  const [request, reload] = useState(0)
  useEffect(() => {
    let generation = request
    const load = async () => {
      const current = ++generation
      try {
        const result = await trpc.cloud.agentSetup.query()
        if (current === generation) setReport(result)
      } catch {
        if (current === generation) setReport('error')
      }
    }
    void load()
    window.addEventListener('focus', load)
    return () => {
      generation++
      window.removeEventListener('focus', load)
    }
  }, [trpc, request])
  return (
    <div className="mt-2">
      <div className="flex items-center justify-between gap-3">
        <p className="settings-prose" role="status">
          {report === undefined
            ? 'Checking saved setup…'
            : report === 'error'
              ? 'Couldn’t read the saved setup.'
              : report === null
                ? 'Waiting for one of your computers to share its setup.'
                : `Version ${report.version} · ${report.files.length} ${report.files.length === 1 ? 'file' : 'files'} · ${report.omitted.length} skipped`}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={report === undefined}
          onClick={() => {
            setReport(undefined)
            reload((v) => v + 1)
          }}
        >
          Check again
        </Button>
      </div>
      {report && report !== 'error' && (
        <>
          {report.omitted.length > 0 && (
            <ul className="settings-prose my-2 max-h-40 space-y-1 overflow-auto break-words">
              {report.omitted.map(({ path, reason }) => (
                <li key={path + reason}>
                  <code>{path}</code> — {reason}
                </li>
              ))}
            </ul>
          )}
          {report.files.length > 0 && (
            <details>
              <summary className="settings-label cursor-pointer">
                Saved files and MCP servers
              </summary>
              <ul className="settings-prose mt-2 max-h-48 space-y-1 overflow-auto break-words">
                {[...report.files, ...report.servers].map((name) => (
                  <li key={name}>
                    <code>{name}</code>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  )
}
