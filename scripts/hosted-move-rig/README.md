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
- the front router and Postgres;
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

These run on host A, with Chromium. Both need `RIG_SOURCE`, `RIG_APP`, `RIG_API` and the
passwords; see each file's header.

- `move.ts` makes the move through the real screens:
  1. On the hosted account page, it signs in and gets an import grant.
  2. On the self-hosted Settings → Machines → **Move server**, it starts the move.
  3. It records each step the screen shows, with its time, bytes and rows, in
     `timeline.json`, and takes screenshots.
- `check.ts owner|keys|members` runs the after-move checks.

`admin.ts` makes single administrator calls (pairing codes, invitations, the machine list).
`rig.sh admin <command>` runs them inside the `source` container.
