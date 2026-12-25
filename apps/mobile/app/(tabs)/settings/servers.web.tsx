import { Redirect } from 'expo-router'

/** A website belongs to the server that served it: it has no list to switch. */
export default function Servers() {
  return <Redirect href="/settings" />
}
