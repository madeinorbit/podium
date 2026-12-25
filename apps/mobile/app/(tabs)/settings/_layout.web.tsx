import { Slot } from 'expo-router'
import { SettingsOpening } from '../../../src/screens/settings-opening'

// A reload on a detail page still has Settings under it to go back to.
export const unstable_settings = { initialRouteName: 'index' }

export default function SettingsLayout() {
  return (
    <SettingsOpening>
      <Slot />
    </SettingsOpening>
  )
}
