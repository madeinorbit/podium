# Mobile: what it takes to be on par, then best in class

Written for POD-346. Everything below was checked against the code and against a
live isolated instance serving a freshly exported phone bundle — not inferred.

---

## 0. The thing that matters most: nothing you fix reaches the phone


The repo ships the units that are supposed to prevent exactly this —
`scripts/systemd/podium-web.service` ("rebuilds apps/web/dist and apps/mobile/dist …
runs at boot and on every redeploy") plus `podium-redeploy.path`/`.service`. **Neither
is installed on this machine.** Only `podium-server`, `podium-daemon` and
`podium-janitor` are. So both dists only ever change when a human remembers to run
the build by hand, and every mobile fix since has been sitting on `main`, invisible.

That single gap explains the premise of this issue: "a lot of recent changes did not
yet make it to mobile." They were written. They were merged. They were never built.

**Fix first, before any feature work:** install `podium-web.service` +
`podium-redeploy.path`, or add a deploy step that runs
`bun run --filter @podium/mobile build:web`. Until then every item below has a
five-minute shelf life.

---

## 1. The two bugs you hit

### "I added a task in the Work tab and nothing ever happened"

The Work tab's `+` opened **New session**, not New task. A session created that way
is bound to no issue and no worktree — and the Work list is derived from issues and
worktrees, so the agent it spawned was **invisible by construction**. It was not
lost: one is still running right now in `/home/podium/podium` — the *shared root
checkout, on `main`* — doing its own copy of this analysis (session `556eea2f`).

Two things wrong at once: the wrong default action, and a bare session silently
landing an unsupervised agent in the shared checkout.

Fixed: `+` now opens a sheet whose **first and primary action is New task** (which
does create an issue, branch, worktree and agent — verified end to end), with New
session one step down and each option saying where the work will end up. And a task
with nobody on it now has a **Start an agent** button on its page, so a task filed
without "start now" is recoverable from the phone.

---

## 2. Parity ledger

`✓` on the phone · `~` partial · `✗` absent.

### Already good — do not touch
| Surface | Status |
|---|---|
| Tray triage, needs-you ordering | ✓ shared viewmodels with the desktop |
| Offer cards: actions, `--action-input` feedback, artifact thumbnails | ✓ full parity |
| Work list: pinned band, project groups, agent rosters, tuck-away, Snoozed/Closed folds | ✓ same derivation as the sidebar |
| Task board with stages, proposal screening deck | ✓ |
| Session chat: Flat Field rows, tool verdicts, AskUserQuestion answering, scroll-back paging | ✓ |
| Session actions: archive, snooze, clear snooze, rename, kill | ✓ |
| Offline: replica cold-start, outboxed sends | ✓ better than most native apps |
| Terminal pane | ✓ |

### Gaps that change what you can do from the phone
| Missing | Why it hurts | Web equivalent |
|---|---|---|
| **Diff / git review** | You cannot judge a "ready to merge" offer without a laptop. This is the single biggest reason a phone session ends in "I'll look later". | `features/git` dock, `git.status/log/diffFile` |
| **Rebase / PR / merge actions** | You can read that work is done and do nothing about it. | `issues.action` |
| **Issue Artifacts section** | Every agent is instructed to attach reviewable artifacts to its issue. On the phone they are only reachable if an offer happens to name them. | `IssuePanelView` Artifacts, media previews |
| **Issue Todo list + Deferred** | The human-facing progress list agents maintain is invisible. | `DockSection` Todo / Deferred |
| **Subtasks + typed relations** | An epic reads as one flat row; blocked/blocking is a single red line of text. | `IssuePanelView` |
| **Close / archive a task** | Stage can be set to `done` but the closure reason and tuck path are desktop-only. | `issues.close`, tuck |
| **Priority / type / assignee / colour editing** | Create-time only; not editable after. | `issue-page-properties` |
| **Conversation search** | The data is already synced to the phone and unused. | `conversations.search` |
| **Mail / messages** | Cross-issue mail is invisible on mobile. | `features/messages` |
| **Usage + quota** | No way to see you are about to run out mid-flight. | `features/usage`, `quota.summary` |
| **Settings** | Connection stats and logout only. No notifications, harness choice, model/effort, repos, hibernation, accounts. | 20 sections |
| **Specs / workflows / automations / machines** | Absent. Low phone value — list for completeness, not for building. | 4 features |

### Chat gaps
| Missing | Note |
|---|---|
| Image attach / camera | Reviewing or sending a screenshot from the phone is the most natural mobile-only capability, and it is missing. Web has `imageInput` + `SendUserFileBlock`. |
| Model / effort switch per turn | Desktop-only. |
| Queued-send visibility | `outboxSize` exists and is shown only in Settings, not where you sent the message. |

---

## 3. Mobile-native excellence — what "best in class" actually needs

Parity alone will not make this feel like a great phone app. These are the items
that are not on the desktop at all and matter more than most of the table above.


---

## 4. Suggested order


**P1 — the phone becomes decision-capable**
5. Push notifications, which requires the mobile PWA shell (manifest + service
   worker) first, then deep links into the card.
6. Diff review + merge/PR/rebase from the issue screen.
7. Issue screen to real parity: artifacts, todo, deferred, subtasks, close.

**P2 — the phone becomes pleasant**
8. Image attach / camera in the composer.
9. Swipe actions, pull-to-refresh, visible connection state, Android keyboard.
10. Voice input.

**P3 — completeness**
11. Settings that matter on a phone (notifications, harness, model/effort).
12. Conversation search; usage + quota; mail.

---

## 5. Changed in this issue


