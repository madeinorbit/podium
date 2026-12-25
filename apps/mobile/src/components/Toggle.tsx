import type { ComponentProps } from 'react'
import { Platform, Switch } from 'react-native'
import { color } from '../theme/theme'

/**
 * The system switch in Podium's colours. iOS draws its own; react-native-web
 * paints an unstyled one teal, a colour the app has nowhere else (POD-9238).
 */
const webColors =
  Platform.OS === 'web'
    ? {
        trackColor: { false: color.borderStrong, true: color.accent },
        thumbColor: color.text,
        activeThumbColor: color.onAccent,
      }
    : {}

export function Toggle(props: ComponentProps<typeof Switch>) {
  return <Switch {...props} {...webColors} />
}
