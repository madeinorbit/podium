import { Redirect } from 'expo-router'
import { MOBILE_HOME } from '../src/lib/navigation'

/** Replaces Expo Router's generated list of every route, which is no page of ours. */
export default function Sitemap() {
  return <Redirect href={MOBILE_HOME} />
}
