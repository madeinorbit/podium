import { Redirect, useLocalSearchParams } from 'expo-router'
import { MOBILE_HOME } from '../src/lib/navigation'

/** The install/root deep link lands on the issue-first Work surface. */
export default function MobileHome() {
  const { demo } = useLocalSearchParams<{ demo?: string }>()
  // The opt-in fixture mode belongs to the destination too: dropping it here
  // switches the Work screen to the live server during the redirect.
  return (
    <Redirect href={demo === '1' ? { pathname: MOBILE_HOME, params: { demo } } : MOBILE_HOME} />
  )
}
