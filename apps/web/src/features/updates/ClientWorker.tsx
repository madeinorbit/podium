import { useRegisterSW } from '@/app/pwa-register'
import { reportSkew } from '@/app/skew-notice'

/** Keep the app's offline support and reload prompt independent of server maintenance. */
export default function ClientWorker() {
  useRegisterSW({
    onNeedRefresh() {
      reportSkew({
        source: 'assets-replaced',
        severe: false,
        message: 'A new version of Podium is available. Reload to use it.',
      })
    },
  })
  return null
}
