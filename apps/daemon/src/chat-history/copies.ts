/**
 * WHETHER THIS MACHINE COPIES ITS CHATS UP TO THE SERVER (POD-9520), as the setting
 * `transcript-copies` says it. The setting exists only while copies are off, so a machine that
 * holds none copies: the older messages of its sessions, whole long tool outputs and images.
 *
 * It is read from the daemon's database at each question, so it holds with the link down and
 * after a restart. A machine that does not know yet (a fresh one, before its first settings
 * frames) asks as usual, and the server refuses.
 */
import {
  TRANSCRIPT_COPIES_SETTING_KEY,
  TranscriptCopiesSettingValue,
} from '@podium/protocol/daemon'
import type { DaemonSettings } from '../settings'

export class TranscriptCopies {
  private listener: ((on: boolean) => void) | undefined
  private readonly unregister: (() => void) | undefined

  constructor(
    private readonly settings:
      | Pick<DaemonSettings, 'currentSetting' | 'registerSettingHandler'>
      | undefined,
    private readonly machineId: () => string,
  ) {
    this.unregister = settings?.registerSettingHandler(TRANSCRIPT_COPIES_SETTING_KEY, {
      schema: TranscriptCopiesSettingValue,
      apply: () => {
        this.listener?.(false)
        return { outcome: 'done' }
      },
      dropped: () => this.listener?.(true),
    })
  }

  on(): boolean {
    return (
      this.settings?.currentSetting('machine', this.machineId(), TRANSCRIPT_COPIES_SETTING_KEY) ===
      undefined
    )
  }

  /** Called when the setting comes or goes. */
  onChange(listener: (on: boolean) => void): void {
    this.listener = listener
  }

  close(): void {
    this.listener = undefined
    this.unregister?.()
  }
}
