import { Stack } from 'expo-router/js-stack'
import { Easing } from 'react-native'
import { installE2eRouterHook } from '../src/client/e2e-router-hook'
import { RootLayoutShell, type RootNavigationProps } from '../src/client/root-layout-shell'
import { useWorkspaceRoute } from '../src/client/use-workspace-route'
import { registerPhoneServiceWorker } from '../src/lib/phone-service-worker'
import { phoneSheetHistory } from '../src/lib/sheet-history'
import { noticeScreenLayout } from '../src/navigation/notice-screen-layout'
import { color } from '../src/theme/theme'

export const unstable_settings = { initialRouteName: '(tabs)' }

installE2eRouterHook()
// Before the router listens to Back: an open sheet answers it first (POD-9238).
phoneSheetHistory()
// The precached shell is what opens `/mobile` with no network (POD-7179).
void registerPhoneServiceWorker()

const easeOut = Easing.bezier(0.23, 1, 0.32, 1)
const webRouteTransition = {
  open: { animation: 'timing' as const, config: { duration: 120, easing: easeOut } },
  close: { animation: 'timing' as const, config: { duration: 120, easing: easeOut } },
}
const reducedMotionTransition = {
  open: { animation: 'timing' as const, config: { duration: 100, easing: easeOut } },
  close: { animation: 'timing' as const, config: { duration: 100, easing: easeOut } },
}

function WebNavigation({ reduceMotion }: RootNavigationProps) {
  useWorkspaceRoute()
  return (
    <Stack
      initialRouteName="(tabs)"
      screenLayout={noticeScreenLayout}
      screenOptions={{
        headerShown: false,
        animation: 'fade',
        transitionSpec: reduceMotion ? reducedMotionTransition : webRouteTransition,
        gestureEnabled: true,
        cardOverlayEnabled: false,
        cardStyle: { flex: 1, minHeight: 0, backgroundColor: color.bg },
        gestureResponseDistance: 80,
      }}
    >
      <Stack.Screen name="new-issue" options={{ presentation: 'modal' }} />
    </Stack>
  )
}

export default function RootLayout() {
  return <RootLayoutShell Navigation={WebNavigation} />
}
