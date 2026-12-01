# Native startup timing

The iOS build emits bounded, public unified-log records under subsystem
`dev.podium.mobile`, category `startup`. Records contain phase names, monotonic
milliseconds and enum state only. They include no server address, account,
credential, row contents or exception message. The native reporter is optional in
Expo Go and older binaries; those produce partial console diagnostics instead.
A native rebuild and CocoaPods autolinking are required for the native clock.

## What the milestones mean

- `native.image-load`: this app image's Objective-C load hook, before UIKit makes
  the app delegate. OS process creation and earlier dyld work precede it. Keep
  external launch-invocation timing separately.
- `native.application.start/end`: app-delegate launch, including Expo's superclass
  setup. `native.scene-connect.start/end` covers scene/window/React startup.
- `expo.module-registration.start/end`: actual Expo registry work in native code,
  including module definitions. Registrations taking at least 16 ms get an
  `expo.register.<module>` duration. This can run on the JS thread **before the
  application JS entrypoint**. It is not a measurement of database I/O.
- `js.entry`, `js.metro-runtime.end`, `js.crypto-ready`, `js.router.start/end`:
  ordered application entry work. React Native's own initialization may precede
  this entrypoint. Native React-load and content-appearance notifications are
  separate markers, not definitions of usable content.
- `profile.*`, `server.readiness.*`, `auth.*`: profile URL/cleanup/storage/preflight,
  server readiness, and auth decisions. Retried async phases get `.2`, `.3`, etc.
  Failed phases still emit their start and error before any screen can mount.
- `agents.setup-check/save`: the final per-profile agent-onboarding decision and
  durable completion. Agent setup and its retry surface can be first-usable
  screens without mounting Work.
- `replica.side-cache`, `replica.entity-store`, and `replica.*`: AsyncStorage,
  entity-store open, namespace cleanup/flush, outbox open, kernel creation and
  confirmation. **Entity-store open includes SQL and JS hydration/decoding**;
  its elapsed time is not isolated disk time. Use adapter metrics or a thread
  sample to distinguish SQL/prepare/execute/fsync from decoding and registration.
- `pool.*`, `sync.*`, `work.*`: pool attachment, cache admission and sync phases,
  graph import versus pool construction, deferred command/session-context attachment,
  native Work list appearance and committed
  Work readiness. `cache: restored/empty/retained` is independent of process warmth.
- `launch.first-frame`: launch overlay removal after route layout, fonts and the
  existing bounded native-search transition. This is a layout/reveal signal.
- `launch.first-usable`: that reveal joined with a usable screen. For Work this
  requires committed readiness, navigator focus and the real native List's
  appearance. A valid empty or offline/cached list counts; background refresh
  need not finish. Sign-in, setup and recovery screens report their own layout.
  These markers do not prove a later row paint or that the app is fully idle.

Command-launch and shell attachments wait for the launch overlay to disappear;
they do not start on a timeout while a slow first frame is still rendering.
A principal disposed before reveal cancels that wait. Work reads the shared
sidebar collection's loading state, so cached/offline and valid empty Work do
not depend on the deferred session reader. An incomplete first sidebar download
still loads normally; authentication, profile and replica admission keep their
existing owners.

Each phase is its own short record, rather than one report that unified logging
can truncate. Early JS records buffer until the native sink is available. The
first launch is bounded at 160 ordinary marks and 24 context changes, with space
reserved for completion. There is no startup timeout or network behavior in the
tracer. Diagnostic failures cannot fail boot.
The initial pool's deferred phases keep logging after first usable, with the
same bounds; that checkpoint is never moved or emitted again.

`process-cold` means the first instrumented JS runtime in this native process,
`js-reload` means another runtime in that process, and `warm-resume` means returning
from background after the original launch completed. Warm Work timing joins two
animation frames after the JS active callback with the same current native-list
and readiness conditions; it does not rerun auth, readiness, replica boot or the
splash. At most eight resumes are recorded per runtime. A resume of another route
leaves first-usable incomplete rather than guessing that route's data is ready.

## Capture one comparable trial

Obtain the coordinator's simulator handoff and `ios-simulator` lease before any
install, launch or native UI input. Build from the issue checkout using its pinned
Bun and its own installed dependencies. See [iOS releases](mobile-ios-release.md)
for native build guidance. Capture a stalled build's waiting parent and child
before retrying, and coordinate host recovery with the operator.

Start a separate stream **before** the authorized launch or foreground action:

```sh
xcrun simctl spawn "$startup_device_id" log stream --style ndjson --level info \
  --predicate 'subsystem == "dev.podium.mobile" AND category == "startup"' \
  > /tmp/startup-trial.ndjson
```

Stop the stream after first-usable or a visible recovery screen. Record the PID
from `simctl launch` and produce a report from the repository root:

```sh
bun apps/mobile/scripts/startup-report.ts --input /tmp/startup-trial.ndjson \
  --pid "$startup_process_id" --out /tmp/startup-trial.json
```

For a signed-in cold Work capture, also pass
`--require-mark pool.commands.end --require-mark pool.session-context.end` to
require the deferred boot tail. First usable alone does not establish that the
later boot phases were captured. Capture until those phases finish, then reduce.
An older baseline without command markers can require just the session-context end.

The reducer also accepts `log show --style json`. It refuses mixed processes or
multiple JS traces, and exits 2 for missing/truncated phases. `complete: false`
is partial evidence, not a successful timing. Native uptime and JS performance
clocks are aligned with a bracketed synchronous sample; the report records half
the call's duration as alignment uncertainty. Do not add overlapping phase spans.

For every comparison retain:

1. Source SHA, build configuration/number, device/OS, host CPU load and memory
   pressure, capture overhead and exact procedure.
2. Process state: terminate then launch for process-cold; background then reopen
   for a same-PID warm resume. A JS reload is its own category.
3. Storage state: retain the same principal, profiles, credentials, SQLite files,
   replica cursor and Work folds/filter/route. Record `restored/empty/retained`, online or
   offline admission and any cache migration. Never erase the existing account
   to manufacture an empty-cache trial.
4. First-frame/first-usable phase report and the smallest external observation
   needed to confirm the screen is usable. If using a stable crop, keep its
   observation interval and input/automation overhead; it is not an exact paint.
5. Interleaved baseline/candidate trials under comparable load. One shared-host
   cold trial is an observation, not a distribution or a speedup guarantee.

Sample the process over the suspect interval when necessary. Keep UIKit main
thread, JS execution/native module registration, actual SQL bridge/I/O and
background workers separate. Early samples that miss the later boot interval
cannot attribute the entire reveal time.
