import { expect, it } from 'vitest'
import scenePlugin from './with-scene-lifecycle.js'
import plugin from './with-startup-timing.js'

const { instrumentAppDelegate } = plugin as unknown as {
  instrumentAppDelegate(source: string): string
}
const { adoptSceneLifecycle } = scenePlugin as unknown as {
  adoptSceneLifecycle(source: string): string
}
const source = `internal import Expo
@main
class AppDelegate: ExpoAppDelegate {
  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
#if os(iOS) || os(tvOS)
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(withModuleName: "main", in: window, launchOptions: launchOptions)
#endif
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}`

it('brackets the full superclass launch and leaves result/launch options intact', () => {
  const result = instrumentAppDelegate(source)
  expect(result).toContain('internal import PodiumStartup')
  expect(result).toContain('PodiumStartupClock.mark("native.application.start")')
  expect(result).toContain('defer { PodiumStartupClock.mark("native.application.end") }')
  expect(result).toContain(
    'return super.application(application, didFinishLaunchingWithOptions: launchOptions)',
  )
  expect(instrumentAppDelegate(result)).toBe(result)
  expect(
    instrumentAppDelegate(result.replace('internal import PodiumStartup', 'import PodiumStartup')),
  ).toBe(result)
})

it('composes with scene lifecycle regardless of config-plugin evaluation order', () => {
  expect(adoptSceneLifecycle(instrumentAppDelegate(source))).toBe(
    instrumentAppDelegate(adoptSceneLifecycle(source)),
  )
})

it('refuses to silently omit native timing when the template changes', () => {
  expect(() =>
    instrumentAppDelegate(
      source.replace('didFinishLaunchingWithOptions launchOptions', 'renamed launchOptions'),
    ),
  ).toThrow(/launch method/)
})
