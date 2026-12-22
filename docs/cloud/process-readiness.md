# Hosted process readiness

Probe `GET /ready` on every API, machine, worker and Sync process. A ready process returns
200 `{"ready":true}`. A process that cannot take traffic returns 503
`{"ready":false,"reason":"store"}`, `"ledger"`, `"wake-up"` or `"stopping"`.
The store must have opened and passed the Postgres migration ledger check; SQLite must have
finished migrating. The process's workspace wake-up listener must be connected or have its
polling fallback enabled. Readiness is withdrawn synchronously when shutdown begins.

`GET /health` is hosted liveness: it answers 200 `ok` once the listener opens, independently of
public release feeds. Sync keeps its 200 `{"ok":true,"role":"sync"}` response. The separate
`GET /readiness` route continues to describe setup and data-plane availability; its contract
is unchanged. Use `/ready` for traffic admission and rolling deployment checks.

Hosted processes have no server-transfer recovery: they neither inspect a transfer journal
nor register server-move services. Recover the database from its managed backups. The deployment
replaces server processes; an individual process does not update or restart its own installation.

Hosted processes never read, mint or advertise an installation update signing key. Daemon hello
answers omit `updatePubkey` and `updateKeyRotations`, and all advertised update targets use
`trust: 'release'`, verified with the daemon's baked `PODIUM_UPDATE_PUBKEY`. An instance-trust
target is refused. Workspace administrators continue to approve their own daemon update waves;
daemons below `MIN_ADMITTED_DAEMON_WIRE_VERSION` receive the existing permanent update notice.

Self-hosted servers keep their installation signing key, transfer recovery and packaged restart
health gate. Their `/ready` route follows store, schema and wake-up readiness independently of
release-feed resolution, just as hosted processes do.
