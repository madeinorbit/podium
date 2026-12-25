import { Platform } from 'react-native'
import { gutter } from '../../theme/theme'

/** The sheet's text column: UIKit's 16pt margin, or the phone web's gutter. */
export const COMPOSE_GUTTER = Platform.OS === 'ios' ? 16 : gutter
