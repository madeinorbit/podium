# Native terminal output fixture

The native terminal retains its authenticated app-side SocketHub. Output crosses
the Expo DOM imperative bridge as base64; input, viewport statements and the
header's takeover action keep their direct routes.

The output queue encodes at most 16 KiB and 32 events in one macrotask. It sends
one batch, waits for xterm's parser acknowledgement, then schedules another
macrotask. State, legacy reset, attach and output share the FIFO. Detach cancels
queued work; globally unique batch IDs and a receiver attach generation reject
late acknowledgements and parse callbacks from an earlier mount. Frames may be
split at arbitrary byte boundaries, including inside UTF-8 and escape sequences.

The SocketHub has no terminal producer-pause API. Raw pending output is retained
while the renderer catches up. The 16 KiB bound applies to each encoding turn and
the WebKit/parser backlog, not the total raw backlog on app JS. A producer that
permanently outruns rendering still needs end-to-end flow control.

## Focused correctness

Select the Bun version from `mise.toml`, install checkout-local dependencies, and
run from the repository root:

```sh
bun run setup:worktree
bun run test:file -- \
  apps/mobile/src/terminal/terminal-output-queue.test.ts \
  apps/mobile/src/terminal/terminal-output.native.test.tsx \
  apps/mobile/src/terminal/terminal-dom-bridge.test.ts \
  apps/mobile/src/terminal/terminal-dismiss.test.tsx \
  apps/mobile/src/terminal/terminal-keyboard.native.test.tsx
```

These cover every byte value, subarrays, empty frames, base64 padding, large
replay, split Unicode under the real parser, picture bytes, legacy reset,
state/attach ordering, backpressure, yielding, stale lifecycle callbacks, native
unmount, and input/viewport/takeover routing while output waits.

## Local WebKit measurement

The fixture has no socket or real session. It runs the shipped queue in a
separate JS worker and the shipped bridge and xterm mount on the browser page.
It compares the previous synchronous callbacks with the bounded queue using an
8 MiB replay followed by 384 bursts of 32 × 1 KiB at an 8 ms interval (12 MiB).
The last line contains a Unicode sentinel.

```sh
bun scripts/validation-admission.ts heavy --label terminal-output -- \
  bun --conditions=@podium/source scripts/terminal-output-benchmark.ts
```

Open the printed loopback URL in desktop WebKit. Run **synchronous**, type into
the responsiveness input and toggle the terminal twice during the burst. Save
the JSON report, then repeat with **scheduled**. Wait for each run to finish
before starting another. `window.terminalOutputFixture.report()` returns the
last result; `run('synchronous' | 'scheduled')` also returns it as a promise.
Stop the server after collecting evidence; its signal handler removes the
temporary build directory and admission releases the heavy-test lease.

The report separates isolated base64 encoding, app-JS macrotasks/heartbeat gaps,
Expo-style JSON script construction, WebKit script evaluation, byte decoding and
write submission, and time from write submission to parser completion. Parse
completion includes queue wait and is not parser CPU time. Script evaluation
includes the initial synchronous decode; asynchronous continuations are also
recorded by decode/submit samples. Totals for these overlapping measurements must
not be added together. Timer precision can round short operations to zero.

The report also records peak pending parser bytes, total received/expected bytes,
the final visible sentinel, and input/navigation event counts. Use the correctness
tests for exhaustive byte equality; byte counts and the sentinel alone do not
prove it. The fixture's unchanged codec calibration runs before responsiveness
sampling in both modes.

The worker is a desktop JS stand-in for app JS. Its string messages approximate
the dispatch boundary; they do not measure RN's native module, Hermes, iOS
navigation, or device-specific WKWebView scheduling. Native verification belongs
in a coordinator-arranged device slot.

## Coordinator-owned native check

Use the candidate app and a dedicated disposable PTY, with no other session's
input or control changed. Run the same finite output producer there:

```sh
bun --conditions=@podium/source scripts/terminal-output-benchmark.ts --stdout
```

During output, type into the local input and navigate away/back. Check the final
sentinel, reconnect/replay, and keyboard/rotation sizing. Profile app-JS
`createTerminalOutputQueue`/`encodeFrameBytes`, Expo's `injectJavaScript` call,
and WebKit `decodeFrameBytes`/xterm parsing separately. Record the app build,
device/runtime, rates, input/navigation delays and frame/order outcomes. Device
installation or input requires the coordinator's handoff.
