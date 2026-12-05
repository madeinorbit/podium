# UX Batch 2026-06-21 — Design

Worktree: `worktree-ux-batch-2026-06-21` (branched from local `main` `0bee95c`).
Leave unmerged for user review. Runtime-verify interactive items before claiming done.

## Decisions (user-confirmed)


## Workstreams & items

### A. Sidebar — `apps/web/src/Sidebar.tsx`, `derive.ts`, `home.ts`, `styles.css`

1. **Pin icons default-invisible.** `PinButton` hidden unless pinned; appears on row
   hover (`group-hover`). When hidden, item text uses full width. Pinned pins stay visible.
2. **Stale section.** Within each worktree group AND the NEEDS-YOUR-ATTENTION group:
   if total sessions in the group > 5 AND there are > 3 non-working sessions inactive
   > 16h, keep the 3 most-recently-active visible and collapse the remaining stale
   candidates into a `Stale` subsection (collapsed by default) at the bottom of that group.
   "Non-working" = `attentionGroup(s) !== 'working'`. "Inactive > 16h" = `now -
   Date.parse(lastActiveAt) > 16h`. Pure partition fn in `derive.ts` (TDD).
3. **Worktree sort.** (a) Closed `Select` shows the human label ("Last used") not the raw
   value (`lastUsed`) — map value→label in `SelectValue`/placeholder. (b) Debug & fix why
   selecting a sort order has no effect on ordering (suspect `setSidebarSettings` optimistic
   state not updating, or sorted list not used for the visible repo list).

### B. Chat view — `apps/web/src/ChatView.tsx`, `chat.ts`, `markdown.ts`, `AgentPanel.tsx`


### D. Codex / Claude naming & titles — `packages/agent-bridge/src/agent-state/codex.ts`, `discovery/providers/codex*.ts`, `discovery/scanner.ts`, `apps/daemon/src/daemon.ts`, `apps/server/src/title-filter.ts`, `relay.ts`

13. **Codex names.** Prefer the native state-DB `title` (set richer/earlier); fall back to
    first prompt. Consider cwd/git for context. (Already partly wired via `onTitle`.)
14. **Codex duplicate on resume.** Dedup by resume ref (codex thread id) so the same agent
    doesn't appear twice — guard at session registration / discovery merge.
15. **Claude title speed.** If the OSC title stays generic ("Claude Code") past a short
    timeout after start, fall back to the transcript first user prompt so it names faster.

### E. Mobile & terminal — `apps/web/src/MobileApp.tsx`, `store.tsx`, `AgentPanel.tsx`, `Workspace.tsx`, `packages/terminal-client/src/url-link-provider.ts`, `terminal-view.ts`

16. **Mobile file open.** Debug why a transcript file-link opens a shell on mobile instead
    of the file viewer; fix so `openFile` shows the file panel on mobile (suspect MobileApp
    not handling `file:` tabs / pane routing). systematic-debugging.
17. **Sentry multiline link.** Fix terminal wrapped-URL hit region so the whole multi-line
    link is clickable, not just the first line (Sentry auth wrapping pattern). Add a
    regression test mirroring the Sentry wrap shape.
18. **Vertical tab list (mobile).** When the session/tab list reaches full height, scroll
    within a max height and overlay above content (not push content down).

## Verification

- Per workstream: `bun run` typecheck/build for affected packages; unit tests for pure fns.
- Interactive items (pins, stale, sticky message, toggle, lightbox, mobile file open,
  terminal link): runtime-verify via the committed Playwright harness against the live UI.
- Commit per workstream so no work is lost.
