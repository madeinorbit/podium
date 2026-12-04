# Telemetry

**Usage reports are on unless you turn them off. Crash reports are off unless you turn them on.**

A Podium host sends one small usage report a day: counts and buckets, never paths, names, prompts
or code. Every field it can contain is in the table below. One switch turns it off: Settings →
Privacy, or `podium telemetry off`. Crash reports carry Podium source lines, so they are sent only
if you turn them on. Nothing is collected while a report type is off, not even locally.

`DO_NOT_TRACK=1` or `PODIUM_TELEMETRY=off` in the server's environment turns everything off,
whatever the settings say.

Operational diagnostics in Podium's local event log are separate from telemetry. A delivery
contradiction records message and session ids, the program and its observed version, the failure
cause, and history-id evidence locally, once per message; it contains no prompt text and is never
sent by either telemetry tier.

This document is the contract. A CI test (`packages/telemetry/src/docs-drift.test.ts`) fails the
build if the field tables below stop matching the schema in code, so this cannot quietly drift
from what actually ships.

## The short version

| | |
| --- | --- |
| **Default** | Usage reports on. Crash reports off. |
| **Asked** | Never during setup. It is a setting, not a question. |
| **Where** | `Settings → Privacy`, or `podium telemetry` from a terminal. |
| **How much** | One report a day, ~400 bytes. |
| **Your IP** | Dropped at ingest. Never reaches the analytics vendor. |
| **Vendor** | PostHog Cloud, behind a Podium-operated relay (named below, on purpose). |
| **Kill switch** | `DO_NOT_TRACK=1` or `PODIUM_TELEMETRY=off` — disables everything. |

## Turning it off (and on)

```sh
podium telemetry                 # local operator overrides; Settings shows effective choices
podium telemetry off             # both tiers off
podium telemetry off --usage     # just one tier
podium telemetry on --crash      # turn crash reports on
podium telemetry show            # the exact pending + last-sent payloads
podium telemetry reset-id        # new random install id
```

Settings → Privacy stores consent in the existing database settings row. Environment and
`config.json` overrides take precedence. `podium telemetry off` writes an operator override
and works even when the server is stopped; the running server resolves that override before
sending, without a restart. The standalone status command shows local operator overrides;
an unset file value does not mean a server-held choice is off.

You can also just edit the file:

```jsonc
{
  "telemetry": {
    "usage": "off",
    "crash": "off"
  }
}
```

An absent value takes the default: absent `usage` counts as on, absent `crash` counts as off. An
explicit `"off"` stays off, and a kill switch beats everything.

## What is sent

Two tiers, consented independently. You can enable one and not the other.

### `usage` — one report per day

The first report goes out about a minute after the server first starts with `usage` on, so a new
install shows up the day it happens; after that, one a day.

```json
{
  "schema": 1,
  "installId": "3f9c1a2e-…",
  "version": "1.4.2",
  "os": "linux",
  "arch": "x64",
  "installAge": "1-7d",
  "machines": "2-5",
  "sessions": { "claude-code": 14, "codex": 2 },
  "features": { "issues": true },
  "labs": [],
  "githubStar": { "shown": { "finished_task": 1 }, "clicked": {} }
}
```

| Field | Type | Notes |
| --- | --- | --- |
| `schema` | `1` | Wire version. |
| `installId` | random UUIDv4 | Minted by the host the first time a report type is on — on a new install that is its first start, since usage reports are on by default. Never minted while every tier is off or a kill switch is set. Not derived from your hostname, username, MAC, or anything else about your machine. Reset it any time with `podium telemetry reset-id`. |
| `version` | e.g. `1.4.2`, or `dev` | Which Podium build. |
| `os` | `linux` \| `darwin` \| `win32` \| `other` | |
| `arch` | `x64` \| `arm64` \| `other` | |
| `installAge` | `0d` \| `1-7d` \| `8-30d` \| `31-90d` \| `90d+` | **Bucketed.** The raw age never exists in the payload. |
| `machines` | `1` \| `2-5` \| `6-20` \| `20+` | **Bucketed**, same reason. |
| `sessions` | counts, keyed by harness | How many sessions you started, per agent kind (`claude-code`, `codex`, `grok`, `opencode`, `cursor`, `pi`, `antigravity`, `shell`). Counts only. |
| `features` | booleans, keyed by feature | Whether you used `issues` — never what you used it on. |
| `labs` | flag ids | The Settings → Labs flags that are on, by id: `workflows`, `automations`, `git-panel`, `messages-panel`, `command-palette`, `session-handoff`, `shipping`, `concertmaster`, `runtime-drivers`, `podium-development`, `shipwright`. Only whether each is on — never a setting. It lets reports from Podium's own development and test installs, which have `podium-development` on, be told apart from everyone else's. |
| `githubStar` | counts, keyed by surface | Only in a report where the star card did something. `shown` and `clicked`, each keyed by `finished_task` or `new_prompt`. Whether you actually starred is not known and not sent. |

### `crash` — rate-limited, one per distinct crash

```json
{
  "schema": 1,
  "installId": "3f9c1a2e-…",
  "version": "1.4.2",
  "os": "linux",
  "arch": "x64",
  "errorType": "TypeError",
  "labs": [],
  "frames": [
    { "file": "apps/server/src/router.ts", "line": 412, "fn": "handleSession" },
    { "file": "packages/runtime/src/config.ts", "line": 187, "fn": "saveConfig" }
  ]
}
```

| Field | Type | Notes |
| --- | --- | --- |
| `errorType` | a fixed list | `Error`, `TypeError`, `RangeError`, `ReferenceError`, `SyntaxError`, `EvalError`, `URIError`, `AggregateError`, or `Other`. A custom error class reports as `Other` — class names never leave your machine. |
| `labs` | flag ids | The same list as in the usage report, read when the crash happened. |
| `frames` | up to 20 | `file` is always a path **inside the Podium source tree**; `line` a number; `fn` an identifier, omitted when there isn't one. |

Two things this tier does *not* do:

- **The error message is dropped entirely.** Not scrubbed — dropped. Messages routinely contain
  paths, repo names, URLs and whatever the failing code interpolated. There is no allowlist that
  makes free text safe, so it never enters the payload.
- **Frames outside the Podium install are dropped, not rewritten.** A stack frame in your own code,
  in `node_modules`, or in node internals is discarded whole. We do not "sanitize" your path down
  to a filename — the basename of your file is still your data.

Crash reports are rate-limited per `(errorType, top frame)` signature, so a crash loop cannot turn
into a beacon.

## What is never sent, at any tier

Filesystem paths · repo names · branch names · issue titles · prompts · transcripts · your code ·
agent output · environment variables · hostnames · usernames · IP addresses (dropped at ingest) ·
any free-text field at all.

**This is enforced by the type system, not by our diligence.** The schema
(`packages/telemetry/src/schema.ts`) admits only enums, bounded numbers, booleans, and strings
pinned by a regex or UUID check. There is no free-string field anywhere in it, so there is nothing
for user data to hide in — and a test walks the schema tree on every CI run and fails if anyone
adds one. If a field isn't in the tables above, it cannot be sent.

## Where it goes

```
your machine  ──POST──▶  pulse.podium.do/v1/u  ──▶  PostHog Cloud
                         (Podium-operated relay:
                          validate → drop your IP → forward → log)
```

The relay's job is four steps: validate the body against the published schema (reject anything
else), **drop the source IP** (never logged, never forwarded), forward to PostHog with a
server-side key, and record the call in a database Podium runs on Cloudflare (D1). That record
holds when the call arrived, what became of it, and the validated report: exactly the fields
above. It holds no IP address and no request headers, and a body the relay refused is recorded
only as refused, never stored. Podium keeps it so we have our own copy of what was sent,
independent of the analytics vendor.

**The vendor is PostHog Cloud**, and we name it here because an undisclosed data processor being
*discovered* is how these things become scandals. The relay exists so that this stays our
implementation detail rather than your problem: no third-party domain appears in your firewall
logs, and we can swap the vendor (or self-host, or drop it for plain ClickHouse) without any
client needing to change.

The relay's source is in this repo: [`services/telemetry-relay/`](../services/telemetry-relay/).
**In fairness: you cannot verify that the deployed relay matches that source.** You are trusting us
either way — we would rather say so than imply a proof we can't give. What you *can* verify is
everything on your side of the wire: `podium telemetry show` prints the exact bytes queued and last
sent, and `~/.podium/telemetry/queue.jsonl` is plain text you can read with `cat`.

To point Podium somewhere else entirely (your own collector, or `/dev/null`):

```sh
PODIUM_TELEMETRY_ENDPOINT=https://my-collector.example podium
```

Resolution order is `PODIUM_TELEMETRY_ENDPOINT` → `config.telemetry.endpoint` → the signed update
manifest → the built-in default. An endpoint override never turns a report type on: it only says
where reports go.

## Who sends

Only a **host** (an `all-in-one` or `server` install) ever sends. Machines that joined your Podium
never emit — they are covered by the setting on the hub.

## Failure

Telemetry never affects Podium. If the relay is unreachable, reports queue (capped at 32 entries /
64KB, oldest dropped first) and are retried at most once per daily flush — no retry storms, nothing
that pesters an air-gapped install. If anything in the telemetry path throws, it is swallowed: a
telemetry problem you can see would be a worse bug than no telemetry at all.

## Why usage reports are on by default

Podium is self-hosted, which means we are otherwise blind: we cannot tell whether a feature is used
by everyone or no one. A signal that only a few installs opt into tells us about those few
installs, not about Podium. So the daily usage report is on by default, and it is kept small
enough that you can read every field it can contain on this page.

Crash reports carry Podium source lines from your machine, so they stay off until you turn them on.

If you would rather send nothing, `podium telemetry off` is a completely legitimate answer. It
takes effect at once, and nothing in Podium will ask you to turn it back on.
