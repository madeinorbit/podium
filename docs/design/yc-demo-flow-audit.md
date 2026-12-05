# YC Demo Flow — Screen Map + Impeccable Audit Summary

Scope: the 3:00 demo script (shell orientation → tasks → agent spawn → RAM pressure → VPS setup → new machine → handoff → mobile). Six parallel `/impeccable audit` passes, one per screen cluster. Companion narration: `yc-demo-narration.md`.

## Screen map (demo beat → surfaces)

| Beat | Surfaces | Score |
|---|---|---|
| Orientation (shell, sidebar, header) | `AppShell.tsx`, `SidebarUnified` / `sidebar-common`, `HostIndicators`, `QuotaIndicator` | 15/20 |
| New agent + native pane | `NewPanelMenu`, `Workspace` tabs, `AgentPanel` (PTY) | 14/20 |
| RAM pressure + handoff | `HostMemoryView`, `ConnectionIndicator`, `SessionContextMenu` (handoff submenu) | 16/20 |
| Mobile beat | `apps/mobile` (own design system, Superade-faithful) | ~3/4 avg |

**Overall: the flow is filmable today.** Every cluster passes the AI-slop test; the issue-color channel, carved elevation, and braille-spinner grammar are distinctive and consistent. All weaknesses are self-inconsistencies against Podium's own DESIGN.md, concentrated in a few camera-visible spots.

## Script ↔ product gaps (fix the script or build UI)


## Demo-critical fixes (what the camera will catch), priority order


## Not demo-blocking but real (batch after filming)

- Keyboard access: hover-only tab close/pin + sidebar row actions, no tablist semantics on Workspace tabs, no arrow-key model in context menus, disabled handoff reasons unreachable to SR (`/impeccable harden` across clusters).
- Micro-text contrast: `text-dim`/`faint` and `muted/70` at 10–11px sit below 4.5:1 in several chrome labels.
- Perf niggles: dep-array-less effects (AppShell, SettingsView), per-pointermove column resize, broad store selectors in warm AgentPanel deck.
- Vocabulary: `#seq` vs `POD-nn` issue refs shown side-by-side in one column; sans-serif machine-voice labels in settings.

## What's genuinely strong (narrate it)

- Issue-color channel with registered `@property` crossfade — signature, demo-worthy.
- Motion discipline: braille spinner + mono timer as the only perpetual motion; grid-rows unfolds; connection hysteresis that never strobes.
- Honest states everywhere: instant memory headline before the /proc walk, blocker copy that says *why* handoff is unavailable, pairing dialog that anticipates the throwaway-tunnel failure.
- Board keyboard model (j/k, anchored menus) is Linear-grade.

## Suggested fix order before filming

1. `/impeccable polish` — token sweep: spawn overlay, sidebar greys, composer, yellows, off-palette badges.
2. `/impeccable quieter` — Signal Rule restoration (tray ambers, dirty-red, wifi pulse).
3. `/impeccable clarify` — remove "coming later"/unverified-shortcut copy.
4. `/impeccable animate` — handoff departure/arrival morph (hero moment).
5. `/impeccable harden` — clipboard guards (live-demo insurance); keyboard work can follow filming.
