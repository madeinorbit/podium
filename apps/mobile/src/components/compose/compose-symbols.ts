import type { AndroidSymbol, SFSymbol } from 'expo-symbols'
import type { AppIcon } from '../icons'

/**
 * The compose sheets' symbols. A bare SF Symbol name draws on iOS and nothing
 * at all in a browser, so each one names its Material twin as well.
 */
function symbol(ios: SFSymbol, material: AndroidSymbol): AppIcon {
  return { ios, android: material, web: material }
}

export const Attention = symbol('exclamationmark.triangle', 'warning')
export const Camera = symbol('camera', 'photo_camera')
export const Cancel = symbol('xmark', 'close')
export const Document = symbol('doc', 'description')
export const Files = symbol('paperclip', 'attach_file')
export const OpensMenu = symbol('chevron.up.chevron.down', 'unfold_more')
export const Photos = symbol('photo', 'image')
export const Remove = symbol('xmark.circle.fill', 'cancel')
export const SearchField = symbol('magnifyingglass', 'search')
export const Send = symbol('arrow.up', 'arrow_upward')
