# Agent state

POD-9385, approved 2026-12-29 and amended 2026-12-30. This records the rules for the
first release. It supersedes the running-state and last-active decisions in
[Records and realtime](POD-7368-records-and-realtime.md) and amends
[ADR 12 D1](../adr/0012-one-home-per-write.md).

## 1. Intent

People use the deck, sidebar, phone and command line to decide where to look next.
They should see when an agent needs help, when it still has work underway and when
Podium has lost contact. They should be able to trust the same answer across surfaces.
Opening a terminal or watching a list must have no effect on the answer.

## 2. Source of truth

A report of the whole current state can correct a missed event. Inferring state from
the wording of an answer makes an ordinary question look like a request, and counting
starts and stops can leave a session working indefinitely after a lost event. Use
self-reports when the agent supplies them. A session without that channel still has
the previous detector. An observation gap has its own value, `unknown`.

## 3. Responsibilities

| Owner | Responsibility |
|---|---|
| Terminal host or driver | Negotiate status support and preserve the reports needed for reattachment. |
| Daemon | Interpret reports, track the turn and remaining work, store the value and report changes. |
| Server | Retain the latest observation, apply access checks and react to changes. |
| Shared model | Turn execution, process status and requests into a word and a stale flag. |
| Client | Join the running feed or the final values, render the word and show detail only when requested. |

The server has no timer for deciding that a quiet agent must have stopped. The same
division applies to a session that has no open client window.

## 4. State and words

`AgentState` in `packages/model/src/entities/agent-state.ts` has a state and a `since`
time. A blocked agent can need permission, an answer, plan approval or authentication.
An idle agent can have an outcome of `done` or `interrupted`. A failed agent can give an
error and retry advice. `waitingOn` counts agents, commands and timers separately.

`turnStartedAt` names a turn across working and blocked states and gaps. Compare instants,
since a client can see a normalized timestamp. `turnFinishedAt` advances on a completed
or failed turn. A person's Stop does not advance it. `workingMsTotal` carries the elapsed
working stretches across reconnects. A command left running can outlast the turn.

Use `sessionStanding` and `taskStanding` in `packages/model/src/predicates/state-word.ts`.
Check whether the task is closed or the session archived first. Otherwise errors and
requests take priority over execution. A process that ended normally with no unresolved
problem is Done. A resting session can still show an unanswered request or an error.

| Session word | Relevant facts |
|---|---|
| Error | Reported failure, crash or failed start |
| Needs you | A block, pending interaction or open offer, with the established coordinator rules |
| Working | Agent working, idle with active child agents, starting for a message, or a busy live shell |
| Waiting | Idle with commands or timers left and no active child agent |
| Unknown | Live agent with no usable report unless starting for a queued message on an online machine |
| Idle | Nothing running, including a start without a prompt or a hibernated session at rest |

A prompt or a queued message means work during startup. Once live, an agent with
no report or an `unknown` report still shows Working while its machine is online and
a message waits. The prompt flag counts only during startup. A usable
report takes precedence over the queue, including an explicit Idle.

Shells have no agent report. Loss of the machine link makes Working and Waiting
stale. For known agent reports, loss of feed liveness does too. Other words remain
visible. A stale worker never counts as active.
For an open task, precedence is Error, Needs you, current Working, current Waiting,
stale Working, stale Waiting, Unknown, Idle, Blocked and Not started. A phase with all
children done can finish once it has no higher-priority work or request.

## 5. Agent sources

| Channel in this release | How it is interpreted |
|---|---|
| Claude terminal | OSC 7501 supplies state. Turn hooks supply boundaries, request content and background work. |
| Claude SDK | `session_state_changed`, `background_tasks_changed` and `result`, plus the actual permission or question. Ignore ambient tasks. |
| Other drivers and sessions without a report | Convert the existing detector at the daemon boundary. |

The terminal host answers the support query even when detached. A level 4 host keeps
validated records with its screen and sends them in pictures. A level 3 survivor
can still serve the session without the new status facility. Historical terminal
replay cannot create a fresh report. A blocked child can make its parent need help.

The terminal reducer distinguishes doing work from waiting on a command. The Stop
hook's list and changes to individual background records describe what remains.
A new prompt or tool activity can begin another turn while those commands are still
running. A later `done` alone cannot erase them. In recordings, the final `done` with
no work left sometimes followed the Stop hook by 1.5 to 3.9 seconds. Delivery can use
the actual turn boundary before this report arrives.

After restart the terminal's retained picture or the SDK replay supplies what it can.
A gap in a replay can leave the state Unknown. A lost Stop while a command survives
can lose the turn's finish time. A status record alone also cannot reconstruct a
child's original permission arguments. See the [classification guide](../agents/agent-state-classification.md)
for recording and replay.

## 6. Transport

The daemon persists the detector checkpoint and the chosen state. Once a process
reports for itself, further detector events cannot replace that report. A new process
can select its source anew. Reports use the durable machine report path. Daemon-local
readers see the state immediately.

On the send path only, wait 300 ms for a brief idle to settle or for missing request
content to arrive. Hold a sign-in block for three seconds. Send other transitions
without a general minimum delay. More than 30 distinct changes in a rolling minute
limits reports to one every five seconds until the rate returns to normal. Flush a
pending state at process end. Recovery can restate the stored value.

## 7. Sync cost

The server keeps `session.agentState` and `session.activity` in typed saved-reading
tables outside the sync change log. The activity feed carries the running session's
time, busy flag, agent fields and liveness. Clients need one subscription for a list.
The first snapshot replaces cached entries. Subsequent batches include explicit
removals. A disconnection changes liveness without rewriting every record.

A stop carries `finalActivityAt`, `finalTurnFinishedAt` and any unresolved `finalState`
in its status write. A late report can advance final values. On restart a previous
run's cached answer cannot identify the new turn. Offers and interactions are separate
facts with their own writes. The server and client rules appear in
[server data](../agents/server-data.md#saved-readings) and
[frontend data](../agents/frontend-data.md#session-state-and-the-reading-cache).

The December design sample attributed 17.4% of sync entries to state and activity.
For the regression test, compare `session` payloads by session ID with the preceding
payload, including its UTF-8 byte length. `store/session-change-log.test.ts` replays ten
turns on each of ten sessions. Running state and activity alone should add zero entries.
The ten stops should add ten. A deployed 24-hour sample must be measured separately.

## 8. Reactions

| Reader | Decision |
|---|---|
| Deliver and steer | The daemon's turn boundary can release a queued message even while background work remains. |
| Stop | Interrupt only the named turn. A later turn is protected and a gap alone cannot prove completion. |
| Notify a parent or finish an await | Wait for remaining work to end. |
| Notify a person | Use the saved transition. Repeating an observation of one request must not create another request. |
| Idle parking and sandbox sleep | Account for remaining work, including commands and timers. Keep the existing backstop and explicit stop rules. |
| Client sounds | Use changes heard on the feed. A snapshot of old state is no new event. |
| Working count, concurrency history and teammate activity | Use `worksNow`, which counts fresh execution even when an offer makes the word Needs you. |

## 9. Access and detail

The state follows session visibility. The summary on a shared task gives teammates
the owner, title and live or idle indication only. The activity feed carries the kind
of request, error classification and `errorDetail`. The saved `contentJson` stays on
the server. Interactions carry the content needed to answer.

A command may contain private information. `session.agentDetail` is a separate
session-visible topic, sent only while watched, at most once per second. It carries
a line of at most 200 characters and up to 20 tasks. The server drops the held value
on disconnect or release. Keep it out of the change log, client cache and diagnostics.

## 10. Compatibility

Client wire version 9 is the minimum. Older applications expect running state on the
record and must update. The migration fills final values and advances the session
generation. Retired database columns remain for compatibility with the earlier build.
Leave removal to its own release. Agents without the new reporting channel continue
through the detector. Further driver conversions can ship independently.

## 11. Visible changes

- Plain questions in a completed answer are Idle with an unread result. A real plan
  approval or another structured request is Needs you. Answer a terminal plan in
  the terminal. The app keeps the request open until that dialog closes.
- Stopping a turn yourself produces no new unread result. Sending a message or receiving
  terminal output also leaves the unread cursor alone.
- An inferred open to-do list no longer creates a request.
- Waiting protects background work from ordinary idle parking. A parent waits for
  that work to finish.
- The private detail line is limited to readers of the session.
- Offline Working and Waiting carry the last-heard indication. Idle, Error and Needs you
  retain their meaning.
