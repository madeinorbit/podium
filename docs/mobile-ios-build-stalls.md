# CocoaPods and Xcode child launch stalls

Use this when Expo prebuild, `pod install`, or an Xcode build stops making progress
without reporting an error. Start with the process that is waiting and its children;
the last printed build phase may only be waiting for another executable to start.

Podium's local native build instructions invoke Expo and Xcode directly. There is no
repository watchdog around those commands. React Native builds from source through
`apps/mobile/plugins/with-patched-react-native.js`, so a quiet interval alone does not
establish a hang. Check compiler activity, downloads and elapsed time before retrying.

## Capture the waiting child

Keep the stalled build open and collect evidence from a second terminal. Record the
source SHA, exact build command, last new log line and how long it has been unchanged.
Keep the macOS, architecture, Xcode, CocoaPods and Ruby versions from setup logs; a
fresh version query may itself wait on a child launch.

```sh
native_stall_dir="$(mktemp -d "${TMPDIR:-/tmp}/podium-ios-stall.XXXXXX")"
/bin/ps -axo pid,ppid,stat,%cpu,etime,comm > "$native_stall_dir/processes.txt"
```

Follow the build's PID and PPID chain in `processes.txt`. CocoaPods may appear as
`ruby`; Xcode may wait through `SWBBuildService`, a shell, or a nested `xcodebuild`.
Identify the child at the end of that chain, rather than choosing an unrelated
process with the same name. Compare another process snapshot a few seconds later
to see whether children are exiting, CPU is active, or the same child remains idle.

Set the PID below to that build child, then take a three-second sample:

```sh
native_child_pid=12345 # Replace with the identified build child's PID.
/bin/ps -p "$native_child_pid" -o pid,ppid,stat,%cpu,etime,comm
/usr/bin/sample "$native_child_pid" 3 -file "$native_stall_dir/child-sample.txt"
```

Sample the waiting parent too if the child is unclear. If sampling is denied, keep
the denial and process snapshot; do not elevate privileges for this procedure. The
files are in `native_stall_dir`. Retain them with the build log as private issue
evidence. Before committing any extract to this public repository, redact account
names, email addresses, private hosts and machine-specific paths.

## Interpret and escalate

A parent waiting for a child does not identify why the child is stuck. Repeated
samples showing a fresh child only at `_dyld_start`, without reaching its program
code, are evidence of a launch stall to investigate on that Mac. That frame alone
does not identify the responsible service. Note any concurrent CPU activity in the
Mac's launch assessment service (`syspolicyd`) and whether other already-observed
fresh executables are affected. Do not start another full native build just to test
the same symptom.

Preserve the evidence before cancelling the build. Avoid repeated prebuilds, Podfile
edits or cache deletion without evidence of a dependency problem. Escalate host
recovery to the operator; this procedure does not restart services, change signing
or disable launch assessment. After operator-directed recovery, retry the same
command and record its exit status and completion marker. A successful retry
establishes recovery for that run, not the general cause.

## Recorded occurrence

POD-7630 records a reproduction at `1c70915930` on macOS 26.3 arm64, Xcode 26.6,
CocoaPods 1.17.0 and Ruby 4.0.10. Fresh children, including a Swift package manifest,
a Hermes build shell and a minimal validly signed program in the Aqua desktop
session, remained at `_dyld_start`. The launch assessment service used about one CPU
core. After an operator-approved, authenticated targeted service restart, fresh
programs launched and the unmodified CocoaPods and nested ExpoModulesJSI builds
completed. The clicktest evidence on POD-7626 records the subsequent successful
native build and install. This is one host's recovery observation; the root cause
beyond that host remains unconfirmed.

Custom Bun cache propagation is tracked separately in POD-7632. A later Metro
dependency-resolution failure needs its own evidence; it does not establish a
recurrence of this launch stall.
