import { type WorkspaceNoticeState, workspaceNotice } from '@podium/client-core/live-connection'
import { openInSystemBrowser } from '@/lib/nativeDesktop'
import { AsciiWordmark } from './podium-wordmark'

export function WorkspaceNotice({
  notice,
  workspace,
}: {
  notice: WorkspaceNoticeState
  workspace?: string
}) {
  const copy = workspaceNotice(notice.refusal)
  const { settingsUrl } = notice
  return (
    <main className="fixed inset-0 flex overflow-auto bg-[#0a0a0e] p-6 text-center text-[#f3f3f8]">
      <section role="status" className="m-auto flex w-full max-w-md flex-col items-center gap-4">
        <AsciiWordmark color="#d7d7e0" />
        {workspace && (
          <div className="mt-2 font-mono text-xs tracking-wide text-[#b3b3bf]">{workspace}</div>
        )}
        <h1 className="text-2xl font-medium tracking-tight">{copy.title}</h1>
        {copy.detail && <p className="text-base text-[#d7d7e0]">{copy.detail}</p>}
        {copy.message && (
          <p className="max-w-full text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-[#b3b3bf]">
            {copy.message}
          </p>
        )}
        {settingsUrl && (
          <a
            className="mt-1 rounded-lg bg-[#d97757] px-4 py-2 text-sm font-medium text-[#2b1208] hover:brightness-110"
            href={settingsUrl}
            onClick={(event) => {
              if (openInSystemBrowser(settingsUrl)) event.preventDefault()
            }}
          >
            Workspace settings
          </a>
        )}
        {copy.retry && <p className="text-xs text-[#9a9aa8]">{copy.retry}</p>}
      </section>
    </main>
  )
}
