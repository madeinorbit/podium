import { Platform } from 'react-native'
import { activeServerBearer, activeServerHttpOrigin, bearerHeaders } from '../client/trpc'
import { startMobileLogging } from './logging'

// Before the router evaluates any route module, so startup failures are captured too.
startMobileLogging(activeServerHttpOrigin, Platform.OS, activeServerBearer, () =>
  bearerHeaders(activeServerBearer()),
)
