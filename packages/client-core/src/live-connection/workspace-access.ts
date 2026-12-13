import type { LiveAuthCheck } from '../accounts/auth'
import {
  WORKSPACE_SUSPENDED_RETRY_MS,
  type WorkspaceRefusal,
  workspaceRefusalFromResponse,
} from './workspace-close'

export type WorkspaceNoticeState = { refusal: WorkspaceRefusal; settingsUrl?: string }

/**
 * One mounted account gate per window or phone profile. The gate replaces the
 * entire runtime (both sockets and sync) while refused. A socket close has no
 * detail, so ask for the member answer once right away, then only once a minute.
 */
export class WorkspaceAccess {
  private receive?: (refusal: WorkspaceRefusal, fromClose?: boolean) => void

  closed = (kind: 'suspended' | 'deleted') => this.receive?.({ kind }, true)

  /** Capture the current gate before awaiting. A late reply cannot reach a new profile. */
  async observe(request: Promise<Response>): Promise<Response> {
    const receive = this.receive
    const response = await request
    if (receive && (response.status === 403 || response.status === 410)) {
      const refusal = await workspaceRefusalFromResponse(response)
      if (refusal) receive(refusal)
    }
    return response
  }

  watch(options: {
    show(notice: WorkspaceNoticeState): void
    check(): Promise<LiveAuthCheck>
    settings(): Promise<string | undefined>
    resume(): void
  }): () => void {
    let notice: WorkspaceNoticeState | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const check = () => {
      if (stopped || notice?.refusal.kind !== 'suspended') return
      timer = setTimeout(check, WORKSPACE_SUSPENDED_RETRY_MS)
      const current = notice.refusal
      void options
        .check()
        .then((answer) => {
          if (stopped || current !== notice?.refusal || answer.kind === 'unreachable') return
          clearTimeout(timer)
          notice = undefined
          options.resume()
        })
        .catch(() => {})
    }
    this.receive = (refusal, fromClose) => {
      if (
        stopped ||
        notice?.refusal.kind === 'deleted' ||
        (notice && fromClose && refusal.kind === 'suspended')
      )
        return
      const first = !notice
      notice = { ...notice, refusal }
      if (refusal.kind === 'deleted') {
        clearTimeout(timer)
        options.show({ refusal })
        return
      }
      options.show(notice)
      if (!first) return
      void options
        .settings()
        .then((settingsUrl) => {
          if (stopped || !settingsUrl || notice?.refusal.kind !== 'suspended') return
          notice = { ...notice, settingsUrl }
          options.show(notice)
        })
        .catch(() => {})
      if (fromClose) check()
      else timer = setTimeout(check, WORKSPACE_SUSPENDED_RETRY_MS)
    }
    return () => {
      stopped = true
      clearTimeout(timer)
      this.receive = undefined
    }
  }
}
