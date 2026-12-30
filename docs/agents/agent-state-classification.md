# Agent state and transcript classification

Start with the [state design](../design/POD-9385-agent-state.md). Use a report to decide
what the agent is doing now. Use transcript markers to decide how to render a message.
A finished answer can contain a question mark without creating a request for the person.

## Find the source

1. **Claude in a terminal.** `packages/pty/vendor/podium-host` answers the OSC 7501
   support query when enabled. It keeps validated reports in terminal pictures.
   `packages/pty/src/host.ts` exposes the current records on attach and changes thereafter.
   `apps/daemon/src/session-observers.ts` connects them to
   `packages/harness/src/adapters/claude-code/status.ts`. A historical replay is silent.
2. **Claude through the SDK.** `packages/harness/src/driver/families/claude-sdk/status.ts`
   reads `session_state_changed`, `background_tasks_changed` and `result`. Ambient tasks
   are excluded. Results and idle can arrive in either order. The driver asks Claude
   to emit session state events and can replay its buffered messages after a restart.
3. **No self-report.** The previous detector in `packages/harness/src/observer.ts`
   still serves other drivers and older sessions. The daemon converts its answer with
   `agentStateFromRuntime`. Once a process speaks for itself, its observations own
   `AgentState` until the next spawn. A detector checkpoint can still advance separately.

The owner in `apps/daemon/src/agent-state/owner.ts` stores the value and prepares a
machine report. Local turn readers use `readAgent`. On the report path, `send-gate.ts`
lets a transient idle or an incomplete block settle for 300 ms and a sign-in block
for three seconds. A burst over 30 changes in a minute limits reports to one per five
seconds. Server readers use [saved readings](server-data.md#saved-readings).

## Interpret a turn

A terminal prompt or a tool hook can start a turn. A Stop hook with its background
list can distinguish a finished turn from an agent still working. Root and child
reports are separate. A blocked child can request help for the session. A child
leaving the picture clears its own record. A SubagentStop list can still contain
the departing child, so do not adopt it as the root's list.

A completed turn can leave active child agents, commands or timers. An active child
keeps the session Working. Only commands or timers left means Waiting. Sending a
message in that interval can open and finish another turn without ending the earlier
command. The queue can deliver at a turn boundary. Ordinary idle parking and the
parent's finish notice must take remaining work into account.

Permission, question, plan and sign-in blocks come from structured requests. Use
the hook or SDK request to supply the card content, including bounded plan text.
A plan dialog in a terminal requires an answer there. Keep its card until the
dialog clears. An SDK plan can take an answer through its request.
A plain answer in plan mode, a sentence that sounds like a question and unfinished
to-dos never manufacture a block. `turnStartedAt` names the turn that Stop targets.
`turnFinishedAt` is the last result or failure that can be unread. Interrupting a turn
leaves the previous finish time alone.

## Check the displayed word

Read `sessionStanding` and `taskStanding` in `packages/model/src/predicates/state-word.ts`
and `sessionDoing` in `seat-attention.ts`. Use the same functions on all surfaces.

| Example | Session word |
|---|---|
| A blocked agent or an open offer | Needs you |
| A running turn, or an active child after the turn | Working |
| Idle with a timer or command left | Waiting |
| An online agent that woke for a queued message and has no usable report yet | Working |
| No usable report from a live agent, with an empty queue or an offline machine | Unknown |
| A completed answer or a turn stopped by the person | Idle |
| An agent error or crash | Error |
| Archived session or closed task | Done |

The machine link and the feed's liveness control the stale mark for Working and
Waiting. A stale report does not count as active. Count with `worksNow`, including
a live worker whose word says Needs you because of an offer. Use the
[client join](frontend-data.md#session-state-and-the-reading-cache) for live fields.
The detail line can contain command text and requires its own watched session topic.

## Record and replay

The redacted fixtures are in `packages/harness/src/adapters/claude-code/__fixtures__/status/`.
Each recording says which version, channel and scenario produced it. It orders OSC,
hook, stream and key events by elapsed time. Start with the matching reducer test.

```sh
bun run test:file -- packages/harness/src/adapters/claude-code/status.test.ts
bun run test:file -- packages/harness/src/driver/families/claude-sdk/status.test.ts
bun run test:file -- apps/daemon/src/agent-state/owner.test.ts apps/daemon/src/agent-state/send-gate.test.ts
```

For a live comparison on an authorized test instance, use `bun run test:agent-status -- plain-turn`
or another scenario in `scripts/agent-status/scenarios.ts`. A changed sequence fails
the comparison. Inspect the event order before changing the reducer or replacing
a fixture. The `--update` switch writes a new recording. Review its redaction before
committing it. Keep paths, account details, credentials and private prompts out of
fixtures. The whole-daemon lab is `bun run test:agent-status:daemon -- plain-turn`.
Start test instances with `PODIUM_DEVELOPMENT=1`.

A host restart can lose hook-only content. An SDK replay gap can leave an agent
Unknown until a fresh report. A lost Stop hook can lose a turn's precise finish time
when background work survives. A missing event is a reason to compare the recording
with live reports, never a reason to infer a request from prose.

## Transcript markers for rendering

The following observations came from Claude Code transcripts in June 2026. They
describe transcript rendering independently of live state.

## Reading assistant records for chat

### The key marker: `message.stop_reason`

Every `type:"assistant"` record carries the parent API message's `stop_reason`:

| `stop_reason` | meaning | count (8 files) |
|---|---|---|
| `"tool_use"` | the assistant paused to call a tool — **more is coming** (intermediate) | 1607 |
| `"end_turn"` | the assistant **finished its turn** — waiting on the user (final) | 98 |
| `"stop_sequence"` | finished on a stop sequence — treat like `end_turn` | 2 |
| missing / `null` | rare (1/1708); treat as turn-final if no tool_use follows | 1 |

### Crucial structural fact: blocks are split across records

Claude Code writes **separate JSONL records per content-block group** within one API message, and
**each split record repeats the parent message's `stop_reason`**. Empirically, **no record contains
both a `text` block and a `tool_use` block** (0 occurrences). So a record is effectively one of:

- a `thinking`-only record,
- a `text`-only record (visible prose),
- a `tool_use`-only record (one or more tool calls).

Content-block type counts (8 files): `tool_use` 733, `thinking` 508, `text` 467.

### → Classification rule for visible assistant text

A `text` block's **own record's `stop_reason`** tells you which kind it is:

```
text block in a record with stop_reason "end_turn" (or "stop_sequence")  → FINAL ANSWER
text block in a record with stop_reason "tool_use"                       → INTERMEDIATE NARRATION
```

Verified by sampling: `end_turn` text = the agent's closing summaries to the user;
`tool_use` text = the "doing X now…" lines between tool calls. This is exactly the
"last text after the last tool call" the product wants to elevate.

Distribution of `text`-bearing records: `tool_use`/has-text = 412 (narration),
`end_turn`/has-text = 53 (answers). (A turn averages several narration lines and one answer.)

### Thinking

`thinking` blocks have shape `{ type:"thinking", thinking:"…", signature:"…" }` — the reasoning text
is in `.thinking` (often empty/redacted, signature-only). `assistantItems` in
`packages/harness/src/adapters/claude-code/transcript.ts` keeps them as `role: 'thinking'` items,
which the chat folds into a "Thought" line.

**Some `thinking` blocks are not reasoning.** Claude also writes short progress updates for the reader
as `thinking` blocks. The head of the `signature` names the kind (protobuf field 2 > 1 > 8,
`narration` or `thinking`), and `claude-code/narration.ts` reads it. A narration block becomes an
ordinary assistant message without `answer`, as in Claude Desktop.

### Edge cases

- **`end_turn` with no text (45 records):** the agent ended a turn whose last content was a tool
  result or thinking, with no closing prose. There is no "final answer" to elevate — fall back to
  showing nothing special (or the last narration).
- **Streaming / partial writes:** rely on `stop_reason`, not record ordering, to find the answer.
- **Older transcripts:** `stop_reason` has been present in everything sampled; if absent, treat a
  trailing assistant `text` record (no tool_use after it before the next user turn) as the answer.

### Buried intermediate answers have NO marker (investigated 2026-06-16)

Agents often answer a question **before** the turn ends — e.g. for the prompt
*"so the fixes have landed on main?"* the answer *"Yes — main is fast-forwarded to
adbd05f…"* was the **first** intermediate (`tool_use`) text block, with the
`end_turn` summary much later. These get missed because they're buried among
narration. We checked whether anything distinguishes a *substantive* intermediate
answer from thin narration:

- **No.** `text` content blocks are exactly `{type:"text", text}` — no flag. The
  record-level keys of an "answer" block and a "narration" block are identical
  (both `stop_reason:"tool_use"`).
- The only signals are **length** (weak — across 8 files, 208 intermediate text
  blocks fall in the ambiguous 80–250 char band, overlapping both classes) and
  **position** (the first text block after a user prompt is *often* the direct
  answer — but not reliably).

So **only the final answer is reliably markable** (`stop_reason`). For buried
answers the pragmatic mitigation shipped here is: the minimap draws **every**
agent-prose block in its own visible tone (distinct from tool steps), so buried
answers are at least *locatable* (hover shows a preview, click jumps). A
**lead-response heuristic** (elevate the first text block after each user prompt)
is a reasonable opt-in if false positives ("Let me check X…") are acceptable —
it'd be computed at the block level in `chat.ts` (which has turn context), not in
the per-record parser.

### Live vs. on-disk

A transcript's `stop_reason` can identify the final answer as it arrives on a live
tail. The agent's status and the list of remaining work decide whether the session
can rest. A final answer can appear while a background command keeps running.

---

## Reading user records for chat

`type:"user"` is overloaded. The distinguishing fields (all on the record, not inside `message`):

| signal | value | meaning | handling (in `claude.ts`) |
|---|---|---|---|
| `isMeta` | `true` | skill-body/slash expansions, "Continue…", SessionStart context | **drop** |
| `promptSource` | `"system"` | harness-injected turn (task-notification, etc.); `origin.kind` names it | **drop** (string content) |
| `promptSource` | `"typed"` / `"queued"` | a **real** user prompt (typed, or queued while busy) | keep → role `user` |
| `message.content` | array w/ `tool_result` | tool output fed back to the model | keep → role `tool` |
| text == `[Request interrupted by user]` | — | a real user **action**, not a message | keep role `user`, set `event:"interrupt"` (render inline, not a bubble) |
| embedded `<system-reminder>…</system-reminder>` | — | injected context inside an otherwise-real turn | **strip the block**; drop the turn only if nothing real remains |

**Why `promptSource`, not content-sniffing:** real prompts can *contain* `<system-reminder>` (the
harness prepends/appends them — e.g. `"<system-reminder>Message sent at…</system-reminder>\nYes"`,
where the real prompt is "Yes"). Dropping by "starts with a wrapper tag" would delete real prompts.
Strip the wrapper, keep the remainder. Do **not** key off `!== "typed"` either — `queued` is real.

`promptSource` distribution (string-content user records, 12 files): `typed` 58, `system` 26, `queued` 1.

### Record types that are NOT conversation (drop them)

Newer Claude Code writes many bookkeeping record types alongside `user`/`assistant`/`system`. None
are conversational; the parser ignores all but `user`/`assistant`/`system`:

`attachment` (file/image payloads — the user msg already references them as image/file *tags*),
`bridge-session`, `mode`, `permission-mode`, `ai-title`, `last-prompt`, `file-history-snapshot`,
`worktree-state`, `agent-color`, `queue-operation`.

- **`queue-operation`** (`{operation:"enqueue"|"dequeue", content}`) carries text but is a queue
  *event*; the queued prompt re-appears as its own `promptSource:"queued"` user record on submit, so
  dropping the queue-operation avoids double-showing it.
