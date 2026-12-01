const { withAppDelegate } = require('expo/config-plugins')

const MARKER = '// @podium startup-timing'
const CLASS = /^(class AppDelegate: [^{]+\{)$/m
const LAUNCH =
  /(didFinishLaunchingWithOptions launchOptions: \[UIApplication.LaunchOptionsKey: Any\]\? = nil\n\s*\) -> Bool \{)/

function instrumentAppDelegate(source) {
  if (source.includes(MARKER))
    return source.replace(/^import PodiumStartup$/m, 'internal import PodiumStartup')
  if (!CLASS.test(source) || !LAUNCH.test(source))
    throw new Error('with-startup-timing: expected the Expo Swift AppDelegate launch method.')
  return `internal import PodiumStartup\n${source}`
    .replace(
      CLASS,
      `$1\n  ${MARKER}\n  private let podiumStartupBegin: Void = PodiumStartupClock.mark("native.app-delegate.init")\n`,
    )
    .replace(
      LAUNCH,
      '$1\n    PodiumStartupClock.mark("native.application.start")\n    defer { PodiumStartupClock.mark("native.application.end") }',
    )
}

module.exports = function withStartupTiming(config) {
  return withAppDelegate(config, (next) => {
    if (next.modResults.language !== 'swift')
      throw new Error('with-startup-timing: expected a Swift AppDelegate.')
    next.modResults.contents = instrumentAppDelegate(next.modResults.contents)
    return next
  })
}
module.exports.instrumentAppDelegate = instrumentAppDelegate
