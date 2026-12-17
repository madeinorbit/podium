// THOUGHT HARNESS ONLY (POD-9063). The phone's web build draws the dark
// palette; the iOS app takes UIKit's semantic colours. `?theme=light` stands
// in for UIKit's light values so a browser capture shows the light look.
const light = new URLSearchParams(globalThis.location?.search ?? '').get('theme') === 'light'
const UIKIT_LIGHT: Record<string, string> = {
  systemBackground: '#ffffff',
  secondarySystemBackground: '#f2f2f7',
  tertiarySystemBackground: '#ffffff',
  systemGroupedBackground: '#f2f2f7',
  secondarySystemGroupedBackground: '#ffffff',
  label: '#000000',
  secondaryLabel: 'rgba(60, 60, 67, 0.6)',
  tertiaryLabel: 'rgba(60, 60, 67, 0.3)',
  quaternaryLabel: 'rgba(60, 60, 67, 0.18)',
  separator: 'rgba(60, 60, 67, 0.29)',
  opaqueSeparator: '#c6c6c8',
  systemFill: 'rgba(120, 120, 128, 0.2)',
  secondarySystemFill: 'rgba(120, 120, 128, 0.16)',
  tertiarySystemFill: 'rgba(118, 118, 128, 0.12)',
  quaternarySystemFill: 'rgba(116, 116, 128, 0.08)',
}
export function semanticColor(iosName: string, fallback: string): string {
  return light ? (UIKIT_LIGHT[iosName] ?? fallback) : fallback
}
export function adaptiveColor(lightValue: string, dark: string): string {
  return light ? lightValue : dark
}
