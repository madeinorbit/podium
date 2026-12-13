// ---------------------------------------------------------------------------
// Harness identity (POD-303): OPEN on the wire, CLOSED in-repo.
//
// DEFINED IN @podium/model (entities/agent.ts) — at L0, beside AgentKind and
// HarnessAgent, so the whole harness-identity vocabulary has exactly one
// definition site. Re-exported here because `HarnessId` IS a wire type and every
// frame in this package that names a harness should be able to reach it from the
// protocol root; the re-export is a convenience, not a second declaration. Read
// the semantics — open vs closed, not-a-principal, and the static-manifest vs
// per-machine-availability split — at the definition.
// ---------------------------------------------------------------------------

export {
  BUILTIN_HARNESS_KINDS,
  type BuiltinHarnessKind,
  HarnessId,
  isBuiltinHarnessKind,
} from '@podium/model'
