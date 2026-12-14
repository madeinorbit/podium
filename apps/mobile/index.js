// Keep these requires ordered. This module has no framework imports before the
// clock, and Metro's web runtime still precedes every React/Router import.
const { startupTiming } = require('./src/lib/startup-timing')
require('@expo/metro-runtime')
require('./src/lib/logging-bootstrap')
startupTiming.mark('js.metro-runtime.end')
require('./src/lib/startup-reporter')
require('./src/lib/crypto-polyfill')
startupTiming.mark('js.crypto-ready')
if (typeof document !== 'undefined')
  require('./src/lib/phone-reload-route').restorePhoneReloadRoute()
startupTiming.mark('js.router.start')
require('expo-router/entry')
startupTiming.mark('js.router.end')
