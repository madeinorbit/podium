import { BlurView } from 'expo-blur'
import * as Haptics from 'expo-haptics'
import { BottomTabBarHeightCallbackContext } from 'expo-router/build/react-navigation/bottom-tabs'
import { useContext, useEffect, useState } from 'react'
import {
  type LayoutChangeEvent,
  Pressable,
  type StyleProp,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  getTabBarMinimized,
  setTabBarMinimized,
  subscribeTabBarMinimized,
} from '../lib/tab-bar-minimize'
import { emitTabReselect } from '../lib/tab-reselect'
import { alpha } from '../theme/mix'
import { color, font, sans } from '../theme/theme'
import { Icon } from './Icon'
import { Activity, KanbanSquare, Rows3, Settings } from './icons'

const ICONS: Record<string, typeof Rows3> = {
  work: Rows3,
  issues: KanbanSquare,
  pulse: Activity,
  settings: Settings,
}

/** Gap between the capsule and the screen edges it floats over. */
const INSET = 12
/** Fixed label row: scroll state never changes the capsule's layout height. */
const LABEL_ROW = 20

/**
 * Structural slice of react-navigation's BottomTabBarProps (the package is not
 * directly importable under bun's isolated install; expo-router provides it).
 */
interface TabBarProps {
  state: { index: number; routes: { key: string; name: string }[] }
  descriptors: Record<
    string,
    {
      options: {
        title?: string
        tabBarAccessibilityLabel?: string
        tabBarItemStyle?: StyleProp<ViewStyle>
      }
    }
  >
  navigation: {
    emit(e: { type: string; target?: string; canPreventDefault: true }): {
      defaultPrevented: boolean
    }
    navigate(name: string): void
  }
}

/**
 * Floating glass capsule, over the content [POD-420].
 *
 * The previous version floated visually but still took its height out of the
 * layout, which is the arrangement iOS left behind: an opaque bar owns a strip
 * of the screen, the list ends at its top edge mid-card, and the safe-area band
 * below it is dead pixels. What ships today — iOS 26's tab bar, and what
 * `expo-router/unstable-native-tabs` gets for free from UITabBarController on a
 * native build — is the opposite: the bar consumes NO layout height, the
 * content runs full-bleed underneath it, and the bar is translucent so you can
 * see what you are scrolling past.
 *
 * This is the web build, where native tabs do not exist, so the behaviour is
 * reproduced directly:
 *
 *  - the dock is absolutely positioned and `box-none`, so it neither takes
 *    space nor swallows taps aimed at the content beside the capsule;
 *  - the capsule is a BlurView (backdrop-filter in Safari) over a scrim in the
 *    bar tier, rather than a flat slab that made content vanish at its edge;
 *  - its measured height goes back to the navigator through
 *    `BottomTabBarHeightCallbackContext`, which is how react-navigation feeds
 *    `useBottomTabBarHeight()`. Screens pad their scrollers by it (see
 *    ../hooks/useTabBarInset) so the last row still clears the bar.
 *
 * Scrolling may hide the labels, but the capsule keeps one fixed height and the
 * state change does no timed animation work. Navigation can therefore retarget
 * immediately without restarting a transition inside the BlurView.
 *
 * The active tab is a bisque chip. Attention stays on the Work rows that own it
 * instead of being duplicated onto navigation chrome.
 */
export function TabBar({ state, descriptors, navigation }: TabBarProps) {
  const insets = useSafeAreaInsets()
  const onHeightChange = useContext(BottomTabBarHeightCallbackContext)

  const [minimized, setMinimized] = useState(getTabBarMinimized)
  useEffect(() => subscribeTabBarMinimized(setMinimized), [])

  // A folded bar must not follow you to the next tab: you arrive at the top of
  // a list you have not scrolled, and the labels are the thing naming where you
  // just landed.
  const focusedRoute = state.routes[state.index]?.name
  useEffect(() => {
    if (focusedRoute) setTabBarMinimized(false)
  }, [focusedRoute])

  // The bar has one height in both states, so this never reflows the scroller
  // under the user's pointer.
  const handleLayout = (e: LayoutChangeEvent) => {
    onHeightChange?.(e.nativeEvent.layout.height)
  }

  return (
    <View
      style={[styles.dock, { paddingBottom: Math.max(insets.bottom, INSET) }]}
      onLayout={handleLayout}
      pointerEvents="box-none"
    >
      <BlurView intensity={32} tint="dark" style={styles.capsule} role="tablist">
        {/* The bar tier over the blur: Safari's backdrop-filter alone barely
            reads on the Dark Ink ground, and the tabs need a stable surface to
            sit on — one that LIFTS off the canvas rather than sinking into it. */}
        <View style={styles.scrim} pointerEvents="none" />
        {state.routes.map((route, index) => {
          const { options } = descriptors[route.key]
          // Expo Router translates href: null into this style. Keep the route
          // navigable from headers without giving it a tab or shifting indices.
          if (StyleSheet.flatten(options.tabBarItemStyle)?.display === 'none') return null
          const label = typeof options.title === 'string' ? options.title : route.name
          const focused = state.index === index
          const IconCmp = ICONS[route.name] ?? Rows3
          return (
            <Pressable
              key={route.key}
              // A TAB, NOT A BUTTON, and the state is spelled twice on purpose.
              // react-native-web 0.21 reads only `aria-*`, so the focused tab
              // reached the browser as an ordinary unlabelled button. Restoring it
              // needs the role to be honest as well: `aria-selected` is ignored on
              // `button`, and it is the tab role that makes "selected" mean the
              // chosen tab. React Native reads `accessibilityState` on device, and
              // it has understood the `tab` role since 0.71. [POD-1664]
              accessibilityRole="tab"
              accessibilityState={{ selected: focused }}
              aria-selected={focused}
              accessibilityLabel={options.tabBarAccessibilityLabel ?? label}
              onPress={() => {
                // Selection feedback, not impact: switching tabs is a picker, and
                // iOS reserves the softer tick for exactly this [POD-366].
                Haptics.selectionAsync().catch(() => {})
                const event = navigation.emit({
                  type: 'tabPress',
                  target: route.key,
                  canPreventDefault: true,
                })
                if (event.defaultPrevented) return
                // Re-tapping the focused tab scrolls its list to the top rather
                // than doing nothing, which is what it used to do.
                if (focused) emitTabReselect(route.name)
                else navigation.navigate(route.name)
              }}
              style={styles.tab}
            >
              <View style={[styles.chip, focused && styles.chipActive]}>
                <View style={minimized && styles.iconAlone}>
                  <Icon as={IconCmp} size={20} color={focused ? color.accentTint : color.textDim} />
                </View>
                <View style={[styles.labelRow, minimized && styles.labelRowMinimized]}>
                  <Text style={[styles.label, focused && styles.labelActive]} numberOfLines={1}>
                    {label}
                  </Text>
                </View>
              </View>
            </Pressable>
          )
        })}
      </BlurView>
    </View>
  )
}

const styles = StyleSheet.create({
  dock: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: INSET,
  },
  capsule: {
    flexDirection: 'row',
    alignItems: 'stretch',
    padding: 5,
    borderRadius: 28,
    // The blur is drawn by the child layer, so the radius has to clip it.
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.hairline,
    boxShadow: '0 6px 24px rgba(0, 0, 0, 0.5)',
  },
  scrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    // The scrim alone must hide what scrolls below: WebKit can leave the blur
    // out, and a row's text then ran through the labels. A hint still shows.
    backgroundColor: alpha(color.bar, 0.93),
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    // The accessibility floor, and it is what limits how far the bar can fold:
    // a minimized tab still has to be 44pt of thumb.
    minHeight: 44,
  },
  chip: {
    // Hugs its label rather than filling the cell: a quarter-width block of
    // bisque is a bigger claim on attention than "you are here".
    alignSelf: 'center',
    maxWidth: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    // Four labels fit the capsule at 320px.
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 7,
    borderRadius: 20,
  },
  chipActive: {
    backgroundColor: color.accentSoft,
  },
  // With its label hidden the icon stands in the middle of the same chip.
  iconAlone: {
    transform: [{ translateY: LABEL_ROW / 2 }],
  },
  labelRow: {
    height: LABEL_ROW,
    overflow: 'hidden',
    justifyContent: 'flex-end',
  },
  labelRowMinimized: {
    opacity: 0,
  },
  label: {
    ...sans(600),
    // A step brighter than the old `textFaint`: the inactive tabs now sit over
    // moving content instead of a flat bar, and had stopped being readable.
    color: color.textDim,
    fontSize: font.micro,
  },
  labelActive: {
    color: color.accentTint,
  },
})
