# Hosted-move rig

A rig that moves a self-hosted Podium workspace to the hosted shape for real, on two test hosts.
It was built for POD-9044 (the hosted move proof and its runbook,
[docs/operations/moving-to-hosted.md](../../docs/operations/moving-to-hosted.md)). Each side has
its own address. Everything in it is synthetic, and every instance runs with
`PODIUM_DEVELOPMENT=1`.

## Host A: the self-hosted side (this folder)

`rig.sh` runs three machines in containers on one Docker host, on a network of their own:

| Machine | What it runs |
|---|---|
| `source` | The self-hosted server on SQLite, all-in-one: its own machine runs no sessions. Port 18787. |
| `laptop`, `buildbox` | Daemons paired to `source`, each running the scripted agent (`tests/e2e/delivery/fake-claude.ts`) as `claude`. |

Every container runs the real top-level parent (`scripts/cli.ts parent --takeover`) from the
checkout, which is mounted read-only. The parent is restarted whenever it exits, as an installed
service is. Agents run under podium-host, built from source by `prepare`.

The workspace is made in three steps:

1. `rig.sh setup members`: the first administrator invites two members (`setup.ts`).
2. `rig.sh seed`: the history, written while the server is stopped (`seed.ts`). It is the
   worklist corpus h1a1: 4,867 issues, their dependencies and 4,304 ended sessions on six
   machines that are never online again, spread over the three members. It adds a delivery
   ledger of `RIG_SEED_MESSAGES` messages (default 700,000, about 1.5 GB). Together these
   match the size of the reference database in
   [pod-6959-workspace-upgrade.md](../../docs/measurements/pod-6959-workspace-upgrade.md).
3. `rig.sh setup live`, through the server's own routes:
   - three sessions running on the daemons, each given 12 turns;
   - each person's issues;
   - two automations;
   - mail, including one message queued for a machine that never comes back;
   - artifacts, an artifact upload left half-sent, and an image held for a session that has
     not started.

`setup live` writes the manifest that the checks read, at
`$RIG_DIR/source/state/rig-manifest.json`.

```sh
R=scripts/hosted-move-rig/rig.sh
$R prepare && $R fresh && $R up && $R setup members && $R seed && $R setup live
```

## Host B: the hosted side

The hosted side lives in the podium-cloud repository, in `apps/hosted-server/move-rig/`. That
copy is built from podium-cloud main, with this repository pinned as its `oss/podium`.
`hosted-rig.ts up` runs the following on one host:

- two api processes and two machine processes;
- the sync process and the background worker;
- the front (Caddy) and Postgres;
- an S3-compatible store and the platform with the account page;
- the client site (web, phone web, account page) behind TLS.

The TLS certificates come from the rig's own certificate authority. Host A's machines are given
that authority (`$RIG_DIR/hosted-ca.crt`) so they trust the hosted address. A control port
(bearer token) can:

- make accounts;
- read the mail the platform sent;
- kill and start any process;
- restart Postgres.

The failure runs use it.

## Driving a move

Everything that drives a browser runs through `rig.sh browser <script>`: Chromium in the
`source` container's network namespace, so the self-hosted server sees a same-machine visitor
on plain HTTP (it refuses sign-in over plain HTTP from any other computer), with the hosted
certificate authority trusted. `RIG_*` variables pass through; see each file's header.

- `move.ts` makes the move through the real screens:
  1. On the hosted account page, it signs in and gets an import grant. The owner's account must
     have room for one more workspace: an unused grant takes a workspace of the plan.
  2. On the self-hosted Settings → Machines → **Move server**, it enters the hosted **API**
     address (not the account page's) and the grant, types the confirmation and starts.
  3. It records each step the screen shows, with its time, in `timeline.json`, and takes
     screenshots. It ends when the screen says the workspace is on Podium Cloud, or when the
     old address replaces the screen with "This workspace moved to Podium Cloud".
  `RIG_STOP_AT=<step>` stops watching once a step is running (a failure run kills then);
  `RIG_GRANT` skips step 1 and reuses a grant (a second move after an abort).
- `cancel.ts`: the owner cancels a move on the hosted account page ("Cancel the move").
- `check.ts owner|keys|members` runs the after-move checks. `members` reads the invitation and
  verification mail from the hosted control port (`RIG_CONTROL`, `RIG_CONTROL_TOKEN`).
  `RIG_ENDED_CWD`, `RIG_ENDED_ISSUE` and `RIG_ENDED_TITLE` name the ended session the owner check
  opens; read them from the source database for the manifest's `queuedMailTo`.
- `old-address.ts` needs neither host: browsers with a real previous build saved go back to the old
  address after a move, in Chromium and WebKit (its header has the settings).
- `saved-website.ts` runs on host B alone, with `RIG_NO_APP=1 hosted-rig.ts up`: the hosted website's
  saved copy in Chromium and WebKit, for the phone and for the web site. It starts without a network,
  takes a newer release, opens only the workspace its address names, and shows no data after a
  sign-out (its header has the settings).
- `worker-starts.ts` needs neither host, only a built site: it counts the starts from the saved copy
  that do not come up, with the worker's garbage collection forced if asked.
- `self-hosted-offline.ts` needs neither host: the web site of a self-hosted server opens after its
  server stopped, in Chromium and WebKit.

`rig.sh agents` lists the scripted agents' processes with their start times: the same
processes before and after a move are the sessions that kept running.

`admin.ts` makes single administrator calls inside the `source` container
(`rig.sh admin <command>`): pairing codes, invitations, the machine list, `move-status` (the
running move) and `move-recover <operation>` (answers the recovery ask of a server that
restarted fenced).

## Disk

The reference-size history is about 9 GB on host A (database, package snapshots, logs). Keep
one copy per side. After each recorded run, collect the evidence, then remove the containers
with `docker rm -f -v` and delete the rig directory on both hosts.
