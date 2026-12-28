# Delegating to other agents (for agents)

Instructions to use **subtasks** or **subagents** mean **Podium sub-issues** for task
tracking and **Podium sessions** for delegated agents by default. This applies to
coordinators and other agents, including read-only research and review. It keeps work
visible in the issue tree and session list.

Use native harness tools only when the user explicitly requests them for that work.
That request permits **both native task tracking and native subagents**, so the work
does not also need Podium sub-issues. A generic request to "use subagents" or "break
this into subtasks" uses the Podium default. Tool availability or convenience does
not grant the exception. Keep the current Podium issue's progress and final handoff
up to date whichever tools the user chose.

For example, "delegate reviews to subagents" means Podium sessions. "Use native
harness subagents for these reviews" permits native subagents and native task
tracking for those reviews. State the chosen tools and scope in each delegate's
instructions. A native subagent must not self-attach to a Podium issue; its parent
handles any Podium issue attachment.

## Podium delegation

You can spawn other agents onto an issue with `podium agent spawn`. Podium deliberately
has **no agent roles, no write-claim, and no activity-based auto-isolation**
. Nothing about your delegate is inferred from how it behaves: placement
is fixed by the spawn decision, and what the delegate *is* rides its session title.

The consequence is the whole point of this guide: **what you tell the delegate is the
only lever you have.** A vague prompt does not produce a vague teammate — it produces one
that shares your files, has no name on the board, and does not know you exist.

Every spawn prompt should carry four things.


## Issue curation boundary

Discovered or adjacent work that can ship independently is a **top-level** issue linked
with `discovered-from`; agent top-level creates land in **Proposed** automatically, so do
not stage or claim them. With Podium task tracking, decomposition of the current
deliverable is a sub-issue under it. If adjacent work blocks shipping the parent, make
it a blocking sub-issue rather than a proposal.

Write `description` for the human: 1–3 concise, jargon-free sentences that stand alone.
Put reproduction steps, file paths, constraints, and agent instructions in `brief`.


## 1. Placement — where it works

```
podium agent spawn --prompt "…" --issue <ref> [--worktree]
```

By default your delegate **shares this issue's workspace** — the same branch, the same
worktree, the same working files you are editing. That is usually what you want for a
reviewer, a researcher, or a spec author.

The thing to internalise: **placement is decided when an issue is created and started,
not when you spawn.** `agent spawn` has no say in it — it inherits whatever worktree the
issue already got. An issue that was never started has no worktree, so a delegate spawned
onto it runs in the repository checkout, not in the parent issue's worktree. So by the time you are writing a spawn command, the only placement
question left is *which issue* you are spawning onto.

`--worktree` does **not** isolate it, and this trips people up. The flag only asserts
that the issue *has* a worktree, turning a silent spawn into the repo root into a loud
failure. The delegate lands in the issue's worktree either way. Pass it for the loud
failure; never pass it expecting isolation.

To isolate a delegate that will **implement concurrently** with you or another
implementer, give it its own **issue**. This is one command, not two:

```
podium issue create --title "…" --parent-id <your issue> \
  --description "<1–3 plain sentences for the human>" \
  --brief "<the full technical brief — included in the agent's first prompt>" --start
```

`--start` does three things at once: it creates the branch and worktree, **and spawns
exactly one agent on it** (`issue start` always spawns — there is no
start-without-agent option). The human summary from `--description` leads the first prompt;
`--brief` follows verbatim with technical context and instructions.

> **Do not follow `--start` with `podium agent spawn --issue <sub>`.** That spawns a
> *second* agent into the same worktree, and the two will silently clobber each other.
> This is not hypothetical: it is the most common way to cause the exact damage the rest
> of this guide is about. If you want one agent on a new isolated issue, `--start` alone
> is the whole recipe.

`podium issue start` is what creates a branch and worktree; `spawn` deliberately never
forks one. The reason is the entity model, and it is worth holding on to because it
answers most placement questions on its own: **a branch is owned by an issue, and a
session never owns one.** So a delegate that needs its own branch needs its own issue —
there is no way to give a *session* a private branch, by design. The happy side effect is
that isolation shows up on the human's board as a sub-issue, which is a unit they already
read, instead of as invisible worktree plumbing.

**In the cloud** the same choice has one more side: who shares a sandbox. A task has one sandbox
for all its agents (`--machine cloud`); add `--sandbox own` for risky or heavy work, competing
attempts or clashing ports, and that agent works on a branch of its own that you `git merge` when
it reports back. For many small sub-tasks of one epic use `--sandbox parent`, or once for all of
them `podium issue update --id <epic> --subtask-sandbox parent`: each has its own worktree in one
shared sandbox.

An agent with `--sandbox own` is the one exception to "a session never owns a branch": its branch is
`<task branch>--<agent>`, cut from the task's branch with its unpushed commits. Each time it
settles, Podium puts its commits on that branch in the task's repository (or keeps them saved until
the task has a worktree) and tells you the branch and the number of commits. Podium never merges
them.

Use `agent spawn --issue` to add a delegate to an issue that is **already started** —
i.e. deliberately, when you want a second session sharing that workspace (a reviewer
alongside an implementer). At that point section 3 applies: say who owns which files.

## 2. Naming — how the board reads

Name the delegate **at spawn**, so it is never anonymous on the board:

```
podium agent spawn --issue <ref> --title "Reviewer: auth flow" --prompt "…"
```

`--title` names the *session*. Do not confuse it with `--new "title"`, which names an
*issue*. A name you pass is agent-sourced, so it never overwrites a name the user set by
hand, and the delegate may still re-title itself as its work becomes clear.

The isolated path has **no equivalent flag** — `podium issue create --start` names the
issue, not the session it spawns. There, tell the delegate to title itself as its first
action, in the `--brief` that becomes its prompt:

> First action: run `podium session title "Spec author"`.

That is also the fallback whenever you want a delegate to name itself once it understands
its own job better than you did. `podium session title` only ever renames the *calling*
session — you cannot retitle a delegate after it has started, so if you care about the
board, pass `--title` at spawn.

Session titles follow the usual rule — 3–5 words naming the thing, not the activity, and
they must distinguish this session from its siblings on the same issue. A board of
`Spec author` / `Reviewer: auth flow` / `Migration backfill` reads like a team; a board
of three untitled `claude session` rows does not.

## 3. Concurrency — who may write what

If two sessions share a workspace, **nothing serializes their writes.** There is no
write-claim and no lock on the filesystem; two agents editing one file will clobber each
other. If that is possible, prescribe the arrangement explicitly. Either assign file
ownership in the prompt:

> You own `apps/cli/src/agent-cli.ts` and its tests. Do not touch
> `apps/server/src/modules/issues/**` — POD-694 is editing it. Mail it if you need a
> change there.

…or have both sides take an advisory lease:

```
podium lock acquire migrations --ttl 10m --wait   # queued if held; 0 granted, 3 queued, 4 timed out
podium lock release migrations                    # release IMMEDIATELY; the next waiter is granted
```

`podium lock` takes **any** name — `podium merge-lock` is only sugar for the lock named
`merge:<branch>`. Also available: `renew`, `cancel`, `status`, `steal`.

Two properties to design around: leases are **advisory** (nothing enforces them — they
work only because both sides agreed to take them) and they **expire** (default 2m; pass
`--ttl` or `renew` for long work).

## 4. Team awareness — who else exists

A fresh session knows its issue. It does not know it has colleagues. Tell it:

- **Who else is on the issue**, and what each is doing — so it does not redo their work.
- **Which machine** they run on — cross-machine agents cannot see each other's files.
- **That mail is how to reach them**: `podium issue mail send <id> --body "…"`. Say this
  explicitly. A delegate that discovers a problem in someone else's file should mail the
  owner, not fix it.

## Phases and coordinators

This applies with Podium task tracking (see the top of this guide for the native-tools
exception). When you orchestrate other agent sessions, plan the work **on the issue
tree**, not in your head, in chat or in a bash queue. The flight deck
(`podium issue deck <id>`) is how the user sees what is done, what is running and what
is coming, and it only knows what is on the tree. A plan that lives in your chat shows
the user nothing ahead.

Solo edit/test/review work, where you do the work yourself, stays flat: no coordinator
claim, no phases, no child tasks. List its steps on the issue panel with
`podium issue todo <id> --add "…"`.

**When to use phases.** Use them when the work has **two or more stages that run one
after another** and grouping them helps the user follow progress. Then use them even if
the user never said "phases". A stage may hold a single task. Otherwise leave phases out
and put tasks directly under the issue: a phase per routine task, or phases around one
agent's ordinary steps, only add rows the user has to read past.

**A phase only groups** (flight deck decision D1). It is a section of its parent, not a
unit of work: it reads done once all its tasks are, and it takes no `blocked-by` edge;
`dep-add` refuses a phase at either end. Waits go between the tasks themselves.

1. **Claim the coordinator role** when the user names you coordinator or you orchestrate
   other agent sessions: `podium issue coordinator <id> --claim`. Sessions on the issue and
   below it then ask you by issue mail instead of the user. Creating a child under your
   own issue also claims the seat, but only an empty one; it never replaces an existing
   or stale coordinator. The seat line in `podium issue prime` says when the issue has no
   active coordinator.
2. **File the whole known plan first.** In your first pass create every phase and every
   task you can already name, later stages included, **without `--start`**. A task
   created without `--start` is only filed: the deck shows it as Not started and it spends
   no spawn budget.
   - One phase per stage: `podium issue create --type phase --parent-id <id> --title "…"`.
     **A new sibling appears at the top of the deck**, so after creating each later phase,
     put it after the one before it: `podium issue move <new> --after <previous>`.
   - One task per unit of delegated work, under its phase (`--parent-id <phase>`).
   - When a later task's split depends on an earlier result (which competitors, which
     files), file one task named for the outcome ("Profile each shortlisted competitor")
     and split or retitle it when that result lands. The brief is read when the task
     starts, so `podium issue update --id <task> --brief "…"` before launching is enough.
3. **Record waits between tasks.** `podium issue dep-add <later-task> <earlier-task>`
   whenever a task needs another task's output: a build that needs its design, a review
   that needs its build, the page that needs the profiles. The deck draws the edge and
   shows the later task as blocked until the earlier one closes. Link only real needs; a
   task that needs nothing from the previous stage gets no edge. Edges enforce nothing:
   neither `issue start` nor `agent spawn` refuses, so launch a task only once what it
   waits on is done.
4. **Launch each task in its turn:**
   - Work that needs its own worktree: `podium issue start <task>`, or `--start` at
     creation for a task you launch right away. That makes the worktree and exactly one
     agent; do not also `agent spawn` onto it.
   - Read-only work such as research: `podium agent spawn --issue <task>` once. With no
     task worktree it runs in the repository checkout, so name the checkout it should read
     and forbid writes.
5. **Accept or send back each task.** A delegate that finishes moves its task to `review`
   and mails you; nothing advances it further, so a task you leave there keeps its phase
   and the deck short of done. Check the deliverable against the brief, then either:
   - accept it: `podium issue close <task> --reason done --note "<what you accepted>"`.
     Closing stops every session on the task, so close only once its delegate has finished
     (the close is refused while one is still working). A phase reads done once all its
     tasks are closed.
   - send it back: mail the delegate's session (`podium issue mail send <task> --body "…"`)
     with concrete reasons: what is missing or wrong and what would make it acceptable.
     Mail does not wake a hibernated session; send to one with
     `podium session resume-and-send <session-id> --text "…"`.

   Accept a research or design task once its output has been used, for example after the
   build task it informed has started from it. Close only your children; your own issue
   stays open for the user to close.

   To be told when a task reaches review instead of polling the deck, subscribe once
   after claiming the role:
   `podium issue subscription add issue.stage_changed:review --source-kind relationship --source-ref my-children`.
   `my-children` matches only direct children; when your tasks sit under phases, use
   `--source-ref my-subtree` instead.

The other issue types: `task` is the default, and `decision` is a question only the user
closes; it blocks whatever waits on it. A decision is a task, so it takes edges: file
the user's review as a decision and make the next stage's tasks wait on it.

**Spawn budget.** Agent-initiated `podium agent spawn` is limited to 10 spawns per
*target* issue per UTC day, shared by every spawn onto that issue, including
mail-triggered ones. Create tasks for real units of work, never to get around a refusal.
Successful spawn output shows the count (`budget: spawn 8/10 today on #336`). A refusal
starts nothing and exits 1 with the reason on stderr (`--json` returns `ok:false` on
stdout instead). Mail a live session on the issue, or ask your coordinator or the
operator.

Check each spawn's exit status and session id before the next launch. A pipeline reports
only its last command's status, so `podium agent spawn … | grep …` hides a refusal from a
script even though the message still reaches stderr.

Example (an epic for a competitor comparison page), all filed in the first pass:

```
Epic: Competitor comparison page        ← you: coordinator --claim
├─ Phase: Discovery                     ← create --type phase
│  └─ Task: Competitor shortlist        ← one researcher; spawn --issue now
├─ Phase: Profiles                      ← move --after Discovery
│  └─ Task: Profile each competitor     ← dep-add <it> <shortlist>; split per competitor later
└─ Phase: Page                          ← move --after Profiles
   └─ Task: Build comparison page       ← dep-add <it> <profiles>; issue start once they close
```

The deck shows all three stages from the start, and the edges say which task waits on
which. When the shortlist lands, split "Profile each competitor" into one task per
competitor, each waiting on the shortlist, and make the page task wait on all of them.
The same work run as eleven helper sessions spawned onto the epic is a flat list on the
deck, and the eleventh spawn is refused by the budget.

## A worked brief

An isolated implementer. One command — `--description` is the human summary and `--brief` is the technical first-prompt content:

```
podium issue create --title "Child session name at spawn" --parent-id 694 \
  --agent grok --model grok-4.5 --start \
  --description "Names child sessions at spawn so delegated work is legible to the human." \
  --brief "
You are implementing POD-699 (Child session name at spawn).

FIRST ACTION: podium session title \"Spawn child naming flag\"
(this path spawns via --start, which names the issue, not the session — so you name
yourself; a delegate spawned with 'agent spawn --title' arrives already named.)

VERIFIED FACTS (do not re-litigate; confirmed at all three layers today):
- 'podium session title' names ONLY the calling session, deliberately — session-cli.ts:208-211.
- 'agent spawn' has no title flag — allowlist agent-cli.ts:62-77, zod gate.ts:41-56.
- createSession already accepts title (service.ts:846), but 'name'+'nameSource' is the
  CURATED slot and wins in the UI (router.ts:285). Land it in 'name', not 'title'.

YOUR WORKSPACE: you have your OWN branch and worktree — you are isolated, so you can edit
freely without coordinating file ownership.

YOUR TEAM (all on machine ludovico): POD-694 is your parent; it is editing prose only, so
it will not touch your code. POD-665 runs concurrently on the spawn path and may touch code
near yours — if you need a change in its files, mail it, do not edit it:
podium issue mail send 665 --body '…'.

CONSTRAINTS: do not merge, do not deploy. Tests required. Vitest runs under bun here:
'bun --bun vitest run …', never 'bun test'.

WHEN REVIEW-READY: podium issue mail send 694 --body '<what changed, file:line, test
results verbatim, what you could not do>'. If a test fails, say so with the output.
"
```

## Rules of thumb

- **Count your agents.** After spawning, confirm you created the number you meant to:
  `podium session status "#<issue>"`. The author of this guide spawned two agents onto
  one issue 22 seconds apart — `--start` spawned one, and an `agent spawn --issue` on top
  spawned another — and they clobbered seven files before anyone noticed. The tell was a
  session id in the spawn output that did not match the one in `session status`. If those
  disagree, you have two agents.
- **Delegate a job, not a task list.** State the goal, the constraints, and what "done"
  looks like; let it find the path.
- **Carry your verified facts across.** You paid to learn them; a delegate that
  re-litigates them burns the same tokens again. Cite `file:line`.
- **Tell it what NOT to do.** Do not merge, do not deploy, stay in your worktree.
- **Ask for honest reports.** Ask for test output verbatim and for what it could not do.
