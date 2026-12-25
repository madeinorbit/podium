import { useRouter } from 'expo-router'
import { ProblemPage } from '../src/components/ProblemPage'
import { useScreenTitle } from '../src/hooks/useScreenTitle'
import { MOBILE_HOME } from '../src/lib/navigation'

/** An address this app does not have: an old link, or a typing error. */
export default function NotFound() {
  const router = useRouter()
  useScreenTitle('Page not found')
  return (
    <ProblemPage
      title="Page not found"
      detail="Nothing in Podium has this address. The link may be old or incomplete."
      primary={{ label: 'Go to Work', onPress: () => router.replace(MOBILE_HOME) }}
    />
  )
}
