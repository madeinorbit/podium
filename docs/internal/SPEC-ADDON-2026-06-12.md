# Spec addon — 2026-06-12

New direction from the founder, delta against `SPEC.md`. Where this conflicts with the
spec, this addon wins; where it's silent, the spec stands.

> **Historical policy note (2026-08-29):** The June draft's statement below that
> `claude -p` bills pay-per-use on a subscription predates the POD-1761 policy
> amendment. Claude headless is now first-class via the persistent Agent SDK, which
> may use the managed subscription credential under an explicit acknowledgement;
> PTY remains the fallback. This dated addon is retained as historical text.

## 1. Settings section *(new — spec had no settings surface)*

A clean, well-structured settings area. First content:


## 3. Chat view *(expands spec §5.4 "toggle native ↔ parsed view" + "low-bandwidth mode" into a first-class feature)*

- Per-agent **instant switch chat ⇄ native**. Chat is the preferred view on mobile;
  native preferred on desktop.
- Design/structure as close as possible to Claude Code desktop/web — it's what people
  know and it's well thought through.
- Chat view **can send messages** (writes through to the harness input).
- **Quick hybrid search** over the transcript.
- **Birds-eye minimap** (Sublime-style, top right): fast scroll across the whole
  transcript; highlights where the user prompted and where the agent worked; click
  scrolls to that point.
- **Full markdown rendering** plus special agent tags (`[image]`, `[file]`…) with links
  and previews.

## 4. Connection indicator *(refines the existing dot)*

Needs an icon, and on hover a tooltip that explains the situation **including a number**
(latency ms / reconnect state).

## 5. Home view *(concretizes spec §5.2 "board of workstreams" — THE differentiator)*

- All agent sessions, **prioritized**: needs-input at top → idle-with-recent-activity
  (today) → active; ordered by recent activity within each group.
- Premise: the user should know **where their attention is needed**. Maximize signal:
  a generic "(needs input)" on every finished session is low-signal; surfacing the *real
  question* the agent asked is high-signal.
- **Kanban option**: user sorts sessions into Planning / Implementing / Testing / Done /
  Icebox (Parked). User-draggable state.
- Every session needs a **good name**: user-set, else derived from the transcript.
- Big win: derive the **state of the WORK** (not the agent) by feeding the transcript to
  the work-LLM.
- **Lost-work section**: sessions that produced code that never merged. Requires tracking
  branches/commits a session produced and checking merge status against the repo.
- **Archive button** on sessions so users can clean their views.

## 6. Sidebar *(refines spec §5.2)*

Compact mirror of the command center, plus: start new work in any worktree, open a shell
anywhere, jump into a repo/worktree. Command center + sidebar are — next to rock-solid
native session access synced across devices — **the core feature**.

## 7. Agent (native) view improvements

- Easy access to all user prompts, especially the initial one.
- Birds-eye / scroll-to-point in the native terminal too if feasible (best effort).

## 8. Voice input


## 9. Conversation search *(concretizes spec §5.5)*


## 10. Usage status bar + analytics *(concretizes spec §5.9)*

- Usage windows in the status bar: **5h and weekly** across subscriptions (grok adds
  monthly). Consider reusing OSS (e.g. ccusage) for broad coverage rather than
  reinventing parsing.
- **Analytics view**: how much got done, tokens spent, API-cost equivalent — over time.

## 11. Notifications *(concretizes spec §5.8)*

Web-standard push, plus native mobile via the free webapp-push bridge apps (ntfy-style)
for platforms without an installed app. Spec's smart routing still applies.

## 12. Ticket system: Linear


## 13. Auto-hibernation *(concretizes spec §5.10)*

- When host memory exceeds a threshold (**80% default, configurable in settings**),
  auto-hibernate idle sessions.
- Opening a hibernated tab offers **one-click resume**.
- Hibernated sessions render differently in tab bar + sidebar (Firefox snoozed-tab
  inspiration).

## Implementation order (chosen)

