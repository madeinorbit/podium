import { type ReactNode, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useWorkspaceRefreshSubtitle } from '../client/workspace-refresh'
import { useScreenTitle } from '../hooks/useScreenTitle'
import { color, font, gutter, mono, radius, sans, space, tracking } from '../theme/theme'
import { Icon } from './Icon'
import { ChevronLeft } from './icons'
import { MenuSheet } from './MenuSheet'
import { PressableScale } from './PressableScale'
import type { ScreenAction } from './screen-actions'

export type {
  ScreenAction,
  ScreenMenuEntry,
  ScreenMenuItem,
  ScreenMenuSection,
} from './screen-actions'

import { ScreenRefreshMark } from './ScreenRefreshMark'

/**
 * Screen scaffold on the flat Dark Ink canvas (`color.bg`, #16171a).
 *
 * Two header modes:
 *  - `large` (tab roots): title block with the actions row on the same line.
 *  - compact (pushed screens): back chevron + title, 44px-bar density.
 */
export function Screen({
  title,
  grouped,
  subtitle: normalSubtitle,
  onBack,
  backLabel,
  backAs = 'chevron',
  leading,
  right: customRight,
  actions,
  children,
  large,
  noHeader,
  safeBottom,
  monoSubtitle = false,
  onTitlePress,
  refreshing,
}: {
  title?: string
  /** Use the system grouped-list ground beneath content and navigation. */
  grouped?: boolean
  subtitle?: ReactNode
  onBack?: () => void
  backLabel?: string
  /** Native only: the system back button's title when it does not go to the previous screen. */
  backTitle?: string
  /** Native only: show the previous screen's name when the bar has room. */
  backButtonDisplayMode?: 'default' | 'generic' | 'minimal'
  /**
   * How the leading dismiss control reads [POD-366]. A pushed destination gets
   * the chevron; a sheet you can abandon (the create forms, settings) gets the
   * word, matching how iOS distinguishes the two.
   */
  backAs?: 'chevron' | 'text'
  /** Slot between the back chevron and the titles (the 18px ID square). */
  leading?: ReactNode
  right?: ReactNode
  /**
   * Trailing header actions. Native draws bar button items; this fallback draws
   * a header button per plain action and leaves pull-down menus to native.
   */
  actions?: readonly ScreenAction[]
  /** Native leading bar items (iOS); this fallback leaves them to native. */
  leadingActions?: readonly ScreenAction[]
  children: ReactNode
  large?: boolean
  noHeader?: boolean
  /** Pay the bottom safe area when no tab bar or sheet owns that inset. */
  safeBottom?: boolean
  /** Kept for callers: every back chevron is unboxed now. */
  bareBack?: boolean
  /** Ledger/chat metadata uses the compact monospace datum voice. */
  monoSubtitle?: boolean
  /** Native only: content runs under the transparent iOS bar (see Screen.native). */
  underHeader?: boolean
  /** Makes the compact title block one button (Messages' contact-name tap). */
  onTitlePress?: () => void
  refreshing?: boolean
}) {
  useScreenTitle(title)
  const refreshSubtitle = useWorkspaceRefreshSubtitle()
  const subtitle = large ? (refreshSubtitle ?? normalSubtitle) : normalSubtitle
  const compactTitles = (
    <>
      {title ? (
        <Text accessibilityRole="header" style={styles.title} numberOfLines={1}>
          {title}
        </Text>
      ) : null}
      {subtitle ? (
        <Text style={[styles.subtitle, monoSubtitle && styles.monoSubtitle]} numberOfLines={1}>
          {subtitle}
        </Text>
      ) : null}
    </>
  )
  const insets = useSafeAreaInsets()
  const right =
    customRight ??
    (actions?.length
      ? actions.map((action) =>
          action.items ? (
            <HeaderMenuButton key={action.label} action={action} />
          ) : action.onPress ? (
            <HeaderButton key={action.label} label={action.label} onPress={action.onPress}>
              <Icon as={action.icon} size={17} color={color.textDim} />
            </HeaderButton>
          ) : null,
        )
      : null)
  return (
    <View style={[styles.root, grouped && styles.grouped]}>
      <View
        style={[
          styles.inner,
          noHeader ? { paddingTop: insets.top } : null,
          safeBottom ? { paddingBottom: insets.bottom } : null,
        ]}
      >
        {noHeader ? null : large ? (
          <View style={[styles.largeHeader, { paddingTop: insets.top + space.md }]}>
            <View style={styles.largeTitles}>
              <Text accessibilityRole="header" style={styles.largeTitle} numberOfLines={1}>
                {title}
              </Text>
              {subtitle ? (
                <Text
                  style={[styles.largeSubtitle, monoSubtitle && styles.monoSubtitle]}
                  numberOfLines={1}
                >
                  {subtitle}
                </Text>
              ) : null}
            </View>
            <View style={styles.right}>
              {refreshing !== undefined ? <ScreenRefreshMark refreshing={refreshing} /> : null}
              {right}
            </View>
          </View>
        ) : (
          <View
            style={[
              styles.header,
              onBack && backAs === 'chevron' ? styles.headerWithChevron : null,
              { paddingTop: insets.top + 6 },
            ]}
          >
            {onBack ? (
              backAs === 'text' ? (
                <PressableScale
                  accessibilityRole="button"
                  accessibilityLabel={backLabel ?? 'Cancel'}
                  onPress={onBack}
                  hitSlop={10}
                >
                  <Text style={styles.backText}>{backLabel ?? 'Cancel'}</Text>
                </PressableScale>
              ) : (
                <PressableScale
                  accessibilityRole="button"
                  accessibilityLabel={backLabel ?? 'Back'}
                  onPress={onBack}
                  style={({ pressed }) => [styles.back, pressed && styles.backPressed]}
                  hitSlop={10}
                >
                  <Icon as={ChevronLeft} size={22} color={color.text} />
                </PressableScale>
              )
            ) : null}
            {leading}
            {onTitlePress ? (
              <PressableScale
                accessibilityRole="button"
                accessibilityHint="Opens task details"
                haptic={false}
                hitSlop={4}
                onPress={onTitlePress}
                style={styles.titles}
              >
                {compactTitles}
              </PressableScale>
            ) : (
              <View style={styles.titles}>{compactTitles}</View>
            )}
            <View style={styles.right}>
              {refreshing !== undefined ? <ScreenRefreshMark refreshing={refreshing} /> : null}
              {right}
            </View>
          </View>
        )}
        <View style={styles.body}>{children}</View>
      </View>
    </View>
  )
}

/** A menu action off iOS: its button, and its entries as the action sheet. */
export function HeaderMenuButton({ action }: { action: ScreenAction }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <HeaderButton label={action.label} onPress={() => setOpen(true)}>
        <Icon as={action.icon} size={17} color={color.textDim} />
      </HeaderButton>
      <MenuSheet
        visible={open}
        {...(action.menuTitle ? { title: action.menuTitle } : {})}
        {...(action.menuSubtitle ? { subtitle: action.menuSubtitle } : {})}
        {...(action.testID ? { testID: action.testID } : {})}
        entries={action.items ?? []}
        onClose={() => setOpen(false)}
      />
    </>
  )
}

/**
 * ONE HEADER GRAMMAR off iOS (POD-9238): Back is a bare chevron on the screen's
 * gutter, and every action beside a title is this 34px chip, whichever screen
 * draws it. Both answer a 44px touch.
 */
export function HeaderButton({
  label,
  onPress,
  children,
  size = 34,
  bare = false,
}: {
  label: string
  onPress: () => void
  children: ReactNode
  size?: 28 | 32 | 34
  bare?: boolean
}) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [
        styles.headerBtn,
        { width: size, height: size },
        bare && styles.headerBtnBare,
        pressed && styles.headerBtnPressed,
      ]}
    >
      {children}
    </PressableScale>
  )
}

const styles = StyleSheet.create({
  grouped: { backgroundColor: color.groupedBg },
  root: {
    flex: 1,
    backgroundColor: color.bg,
  },
  inner: {
    flex: 1,
  },
  largeHeader: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    paddingHorizontal: gutter,
    paddingTop: space.md,
    paddingBottom: space.sm,
    gap: space.md,
  },
  largeTitles: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  largeTitle: {
    ...sans(600),
    color: color.text,
    fontSize: font.largeTitle,
    letterSpacing: tracking[font.largeTitle],
  },
  largeSubtitle: {
    ...sans(400),
    color: color.textFaint,
    fontSize: font.tiny,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 50,
    paddingHorizontal: gutter,
    paddingVertical: 6,
    gap: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  // The chevron's ink, not its box, stands on the gutter.
  headerWithChevron: { paddingLeft: gutter - 8 },
  back: {
    width: 34,
    height: 34,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backPressed: { backgroundColor: color.surfacePressed },
  backText: {
    ...sans(500),
    color: color.accentTint,
    fontSize: font.small,
  },
  titles: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    ...sans(600),
    color: color.text,
    fontSize: font.body,
    letterSpacing: tracking[font.body],
  },
  subtitle: {
    ...sans(400),
    color: color.textFaint,
    fontSize: font.tiny,
    marginTop: 1,
  },
  monoSubtitle: {
    ...mono(500),
    fontSize: 11,
  },
  right: {
    flexDirection: 'row',
    alignItems: 'center',
    // Two 34px buttons with less between them take from each other's 44px.
    gap: 10,
  },
  headerBtn: {
    width: 34,
    height: 34,
    borderRadius: radius.md,
    backgroundColor: color.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.hairlineBar,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerBtnPressed: {
    backgroundColor: color.surfacePressed,
  },
  headerBtnBare: {
    borderWidth: 0,
    backgroundColor: 'transparent',
  },
  body: {
    flex: 1,
  },
})
