import { Tabs } from 'expo-router'
import type { ComponentProps } from 'react'
import { TabBar } from '../../src/components/TabBar'
import { MOBILE_TABS } from '../../src/lib/navigation'
import { noticeScreenLayout } from '../../src/navigation/notice-screen-layout'

export const unstable_settings = { initialRouteName: 'work' }

/** The website draws its own floating tab bar; the tabs are the iOS app's. */
export default function TabsLayout() {
  return (
    <Tabs
      tabBar={(props) => <TabBar {...(props as unknown as ComponentProps<typeof TabBar>)} />}
      // Web keeps the custom floating bar. Blurred native screens freeze in
      // the platform layout; the web navigator leaves scenes mounted.
      screenOptions={{ headerShown: false, freezeOnBlur: true }}
      screenLayout={noticeScreenLayout}
    >
      <Tabs.Screen name={MOBILE_TABS[0].name} options={{ title: MOBILE_TABS[0].title }} />
      <Tabs.Screen name={MOBILE_TABS[1].name} options={{ title: MOBILE_TABS[1].title }} />
      <Tabs.Screen
        name={MOBILE_TABS[2].name}
        options={{
          title: MOBILE_TABS[2].title,
          tabBarAccessibilityLabel: 'Pulse, capacity and usage',
        }}
      />
      {/* A tab, as in the iOS app: with no way in, a person could not reach
          their servers, their devices or Log out (POD-9238). */}
      <Tabs.Screen name={MOBILE_TABS[3].name} options={{ title: MOBILE_TABS[3].title }} />
    </Tabs>
  )
}
