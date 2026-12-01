import { useCallback, useMemo, useState } from 'react'
import type { MobileShell, NoticeTone } from './shell'

/** Compatibility evidence belongs to the live connection, while a storage or
 * migration notice remains owed until acknowledged. Recovery clears only the
 * compatibility channel; it cannot erase or displace a durability warning. */
export function useShellNoticeChannel() {
  const [notice, setNotice] = useState<{ message: string; tone: NoticeTone } | null>(null)
  const [versionNotice, setVersionNotice] = useState<string | null>(null)
  const reportNotice = useCallback(
    (message: string, tone: NoticeTone = 'warning') => setNotice({ message, tone }),
    [],
  )
  const reportVersionNotice = useCallback((message: string | null) => setVersionNotice(message), [])
  const visible = useMemo<MobileShell['notice']>(() => {
    if (notice)
      return {
        ...notice,
        dismiss: () => setNotice((current) => (current === notice ? null : current)),
      }
    if (versionNotice === null) return null
    return {
      message: versionNotice,
      tone: 'warning',
      source: 'compatibility',
      dismiss: () => setVersionNotice((current) => (current === versionNotice ? null : current)),
    }
  }, [notice, versionNotice])
  return { notice: visible, reportNotice, reportVersionNotice }
}
