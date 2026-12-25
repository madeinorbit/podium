import { Platform } from 'react-native'

/** The sheet's text column: UIKit's 16pt margin, or the phone web's 20px gutter. */
export const COMPOSE_GUTTER = Platform.OS === 'ios' ? 16 : 20
