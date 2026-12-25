import { Text, TextInput } from 'react-native'
import { fontFaces } from './font-family'

/**
 * WEB ONLY: text that names no family is set in Geist, not the browser's font.
 *
 * On iOS, text without a family is the system face, which is the app's sans
 * there, so shared code can leave it out and read right. react-native-web gives
 * the same text its own reset, `font: 14px <system stack>`, so on the website
 * the same line came out in San Francisco, Roboto or Arial beside Geist
 * (POD-9238). The reset is one rule per component; naming our face in it fixes
 * every caller, and a style that names a family still wins, because
 * react-native-web orders its atomic classes after its resets.
 *
 * Answers how many rules it changed.
 */
export function applyDefaultFont(
  sheets: readonly CSSStyleSheet[] = typeof document === 'undefined'
    ? []
    : Array.from(document.styleSheets),
): number {
  // Touch both components: their resets are inserted when the modules load.
  void Text
  void TextInput
  let changed = 0
  for (const sheet of sheets) {
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      continue // A cross-origin sheet is not ours.
    }
    for (const rule of Array.from(rules)) {
      const { selectorText, style } = rule as CSSStyleRule
      // `.css-*` are react-native-web's component resets; `.r-*` its atomic styles.
      if (!selectorText?.startsWith('.css-')) continue
      const family = style.fontFamily
      if (!/BlinkMacSystemFont/i.test(family) || family.includes(fontFaces.sansRegular)) continue
      style.fontFamily = `${fontFaces.sansRegular}, ${family}`
      changed += 1
    }
  }
  return changed
}
