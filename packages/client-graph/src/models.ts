import type { AgentNow, Reading, SessionCondition } from '@podium/client-core/live'
import { agentNowOf, type LiveStore, lastObservedAt, lastValue } from '@podium/client-core/live'
import {
  type IssueNavigationModel,
  issuePendingDecision,
  type MissionTaskBucket,
  missionTaskBucket,
  type SessionOlderMessages,
  sessionUnread,
} from '@podium/client-core/values'
import { canonicalDriverIdOf } from '@podium/harness/browser'
import type {
  ConcertmasterEntryWire,
  EffectError,
  EffectRecordWire,
  EffectStatus,
  InstancePreferences,
  IssueBriefWire,
  IssueDescriptionWire,
  IssueGitState,
  IssuePanel,
  IssuePanelArtifact,
  IssuePanelArtifactWire,
  IssuePanelDeferredWire,
  IssuePanelStateWire,
  IssuePanelTodoWire,
  IssueProjection,
  LayoutWire,
  MemoryFactWire,
  NoticeWire,
  PersonalPreferences,
  PinKind,
  PinWire,
  SessionAgentDetail,
  TabOrderWire,
} from '@podium/model'
import { isBuiltinHarnessKind } from '@podium/model'
import {
  type ContextAvailability,
  type ContextCapability,
  type ContextCapacity,
  type ContextModelIdentity,
  type ContextOccupancy,
  type ContextReason,
  type ContextSummary,
  cloudSleepState,
  contextUsagePercentOf,
  type DriverContextWire,
  driverContextFor,
  isMachineOfflineForLiveTerminal,
  retentionAt,
} from '@podium/model/browser'
import {
  type FeatureId,
  type FeatureStates,
  OFFLINE_FEATURE_FACTS,
  resolveFeatureStates,
} from '@podium/protocol'
import {
  type AnyCommandStatus,
  type CommandStatusText,
  commandStatusOf,
  commandStatusText,
  worktreeFreeStatus,
  worktreeRemoveStatus,
} from '@podium/protocol/command-status'
import { type PodiumSettings, resolveRole } from '@podium/runtime'
import { featureEnabled } from './instance-preferences'
import { here, isGone, type Lookup, omitGone } from './lookup'
import type { MessageModel, PendingInteractionModel } from './message-models'
import { ReadObservation } from './read-observation'
import type { CredentialModel, DeviceModel, MemberModel, RepositoryModel } from './requested-models'
import { type SessionActivityTime, sessionActivityAtOf } from './shared/session-activity'
import type { AutomationModel, AutomationRunModel, MachineModel } from './synced-models'

export type { AutomationModel, AutomationRunModel, MachineModel } from './synced-models'
export type {
  AgentProfileModel,
  SubscriptionModel,
  WorkflowBindingModel,
  WorkflowModel,
  WorkflowRevisionModel,
  WorkflowRunModel,
} from './workflow-models'

import { effectiveRecency } from '@podium/client-core/focus'
import type { SessionLiveFields, SessionView } from '@podium/client-core/session-values'
import {
  ISSUE_ADD_SESSION_KIND,
  ISSUE_BEGIN_KIND,
  ISSUE_START_KIND,
  ISSUE_WORK_KINDS,
  SESSION_CONFIGURE_KIND,
  SESSION_HANDOFF_KIND,
  SESSION_LAUNCH_KIND,
} from '@podium/client-core/spawn-agent'
import {
  groupRelations,
  type IssueCloseMemberCounts,
  type IssueCloseScalarSubject,
  type MotionPhase,
  type ReferentExit,
  type TaskProgress,
} from '@podium/client-core/values'
import {
  type AccessRefusal,
  APPROVAL_EFFECT_KIND,
  asSessionId,
  type CoordinatedSeat,
  coordinatedSeat,
  countedWord,
  countsAsWorking,
  credentialRefusalOfCode,
  inPersonalSet,
  isExcluded,
  isFinished,
  isSessionReconnecting,
  messageWaiting,
  NO_INTERACTIONS,
  readEffectStatus,
  SESSION_INTERRUPT_KIND,
  type SeatInteractions,
  type SeatRole,
  type SessionStanding,
  type SessionWord,
  seatErrorClass,
  sessionStanding,
  sessionTurnFinished,
  standingGroup,
  standingMotion,
  standingText,
  turnOpen,
  wordWantsAttention,
  worksNow,
} from '@podium/model/browser'
import type { ReaderQueries } from './reader-queries'
import type { IssueSessionFactReader } from './shared/issue-session-facts'
import type {
  AgentProfileModel,
  SubscriptionModel,
  WorkflowBindingModel,
  WorkflowModel,
  WorkflowRevisionModel,
  WorkflowRunModel,
} from './workflow-models'

/** One shared object per server record. Schema fields and relations are installed
 * once; derived entity facts use @lazy. Views own their per-record companions. */

import { lazy, now } from '@podium/mobx-helpers'
import { action, compareShallow, compareStructural, observable, runInAction } from 'mobx'
import type { IssueStub, PoolCollections } from './collections'
import type { Residence } from './pool'
import type { SeatRelation } from './session-seats'
import { type HoldingCheck, holdingCheckFor } from './shared/holding-relations'
import type { IssueChildCounts } from './shared/issue-questions'
import type { CollectionName, IsLazy, SingleName, SubsetName, TargetOf } from './shared/links'
import { modelRelationRead } from './shared/model-relation-read'
import type { RelationReader } from './shared/relation-reader'
import { FEED_SPELLING } from './shared/repo-from-lane'
import { awaitingMergeOf, type EntityName, type ModelSchema, SCHEMA } from './shared/schema'
import type { SliceIssue, SliceSession, SliceWorktree } from './shared/slice-types'
import type { StoredRow } from './tables'
import {
  DEFER_NEXT_MESSAGE,
  displayRefOf,
  originRefPartOf,
  parseMs,
  prefixPartOf,
  type RepoRow,
  repoTargetPartOf,
  type ViewInputs,
} from './views'
import {
  LOADING,
  type Loaded as LoadedRow,
  type OwnFacts,
  ownFactsOf,
  type RollupInputs,
} from './worklist/rollup'
import { fleetOf, type SidebarSessionFacts, unstarted } from './worklist/sidebar-row'
import type { VisibleInputs } from './worklist/visible'
import {
  EDITABLE_FIELDS,
  type EditableStage,
  type EditPatch,
  type TxId,
  type WritableKind,
} from './write/commands'

const EMPTY_DEPENDENTS: readonly { id: string; type: string }[] = Object.freeze([])

// Direct work-row paint readers need scalar equality when an unrelated stored
// field changes. Other installed stored getters stay plain.
// side-state: declaration: a fixed table, never written after module initialization
const ISSUE_PAINT_FIELDS: ReadonlySet<string> = new Set([
  'title',
  'audience',
  'linearIdentifier',
  'seq',
  'acceptance',
  'stage',
  'closedReason',
  'blocked',
  'branch',
  'gitState',
  'parentBranch',
  'landedAt',
  'landedSha',
  'updatedAt',
  'closedAt',
  'tuckedAt',
])

/** What a model reads from its pool. */
/** Borrow the session document's existing sync/arbitration owner; never copy its text. */
export interface SessionDrafts {
  get(sessionId: import('@podium/model').SessionId): string
  set(sessionId: import('@podium/model').SessionId, text: string): void
}
export interface ModelHost {
  readonly sessionDrafts?: SessionDrafts
  /** This user's conditions (POD-5798): machine online, since and load. */
  readonly live?: LiveStore
  /** TRACKED: the sessions painted as spawn placeholders (`MobxPool.spawnPlaceholders`). */
  spawnPlaceholders(): ReadonlyMap<string, string | null> | null

  readonly issueSessionFact: IssueSessionFactReader
  /** The pool's one row reader (`MobxPool.row`): pending edits overlaid, `LOADING` when not in memory. */
  row(entity: EntityName, id: string, absent?: 'mark'): Lookup<object>
  /** Did I pin this thing? My `pin` record of that kind (POD-6692). */
  isPinned(kind: PinKind, entityId: string): boolean
  /** The pool's shared session object, including an addressed absent session. */
  sessionObject(id: string): SessionModel
  issueObject(id: string): IssueModel
  /** Addressed session fields, independent of payload/residency. */
  sessionAgentKind(id: string): string | undefined
  sessionArchiveField(id: string): boolean | undefined
  /** Open pending interactions addressed to a session (`MobxPool.sessionOpenInteractions`). */
  sessionOpenInteractions(id: string): SeatInteractions
  issueExitKind(id: string): ReferentExit | undefined
  readonly queries: Pick<
    ReaderQueries,
    'issueCloseCounts' | 'issueChildCounts' | 'collapsed' | 'orderKey'
  >
  /** Borrow the data layer's archive partition without copying its IDs. */
  sessionSeatIds(
    relation: SeatRelation,
    issueId: string,
    archived: boolean,
  ): readonly string[] | typeof LOADING
  /** The declared parent key, tracked without reading the source or target payload. */
  formalParent(id: string): string | null
  /** What the row view's parts read. */
  readonly inputs: ViewInputs
  /** What the visibility parts read. */
  readonly visibleInputs: VisibleInputs
  /** What the roll-up parts read (one per pool, shared by every issue). */
  readonly rollupInputs: RollupInputs
  /** One transaction of the write layer's edit log; throws when the pool has no write layer. */
  edit<K extends WritableKind>(entity: K, id: string, patch: EditPatch<K>): TxId
  /** The pool's relation reader: what the relation getters follow. */
  readonly relations: RelationReader
  /** The device's collections: a holding relation's read holds its instance or its tree (POD-7545, POD-7582). */
  readonly collections: Pick<
    PoolCollections,
    | 'held'
    | 'holding'
    | 'subtreeHeld'
    | 'subtreeHolding'
    | 'treeBrings'
    | 'treeHeld'
    | 'available'
    | 'childIds'
  >
  /** An issue's stub: its resident row first (local edits), else the stub the device holds (`MobxPool.stub`). */
  stub(id: string): Lookup<IssueStub>
  /** The addressed model: here, loading, or gone. */
  model<E extends EntityName>(entity: E, id: string): Lookup<ModelOf[E]>
  /** Where a row stands; an absent one answers `loading` and its load starts (first access). */
  resident(entity: EntityName, id: string): Residence
}

function documentText(value: unknown): string {
  return typeof value === 'string'
    ? value
    : ((value as { value?: string } | undefined)?.value ?? '')
}

export class EntityModel {
  /**
   * The schema fields this class answers with its own getter (`installFields`
   * keeps it and adds only the setter).
   */
  // side-state: declaration: a fixed table, never written after module initialization
  static readonly answers: ReadonlySet<string> = new Set<string>()

  constructor(
    readonly entity: EntityName,
    readonly id: string,
    protected readonly host: ModelHost,
  ) {}

  /** The row as the pool shows it (the one reader: tracked, pending edits overlaid). */
  get row(): Lookup<Readonly<Record<string, unknown>>> {
    return this.host.row(this.entity, this.id) as Lookup<Readonly<Record<string, unknown>>>
  }

  /** Schema-installed fields use the same reader, with no copied row. */
  storedField(property: string): unknown {
    const row = this.row
    if (row === LOADING) throw LOADING
    if (isGone(row)) return undefined
    return (row as Readonly<Record<string, unknown>>)[property]
  }
}

/**
 * The members every model instance carries itself (EntityModel's constructor
 * parameter properties). The prototype never carries an accessor of one of
 * these names: Babel's TypeScript transform (Metro: the phone build, web and
 * native) compiles a parameter property to an assignment, which a prototype
 * accessor intercepts (a getter-only one throws), where Vite and Bun define an
 * own property over it (POD-5370).
 */
const INSTANCE_MEMBERS: readonly string[] = Object.freeze(
  Object.keys(new EntityModel('issue', '', undefined as unknown as ModelHost)),
)

/**
 * Install one getter per declared field of `entity` on `prototype`, and a
 * setter per editable one. A field the class already answers is an error,
 * unless the class names it in `answers`: then the
 * class's getter stays and only the setter is added. A key field named like an
 * instance member (`id`) is the instance's own; any other such field collides.
 */
function installFields(
  prototype: EntityModel,
  entity: EntityName,
  answers: ReadonlySet<string>,
): void {
  const spec = SCHEMA[entity]
  const spelling = FEED_SPELLING[entity] ?? {}
  const editable: Readonly<Record<string, unknown>> =
    (EDITABLE_FIELDS as Readonly<Record<string, Readonly<Record<string, unknown>>>>)[entity] ?? {}
  for (const field of Object.keys(spec.fields)) {
    if (INSTANCE_MEMBERS.includes(field)) {
      if (field === spec.key && !Object.hasOwn(editable, field)) continue
      throw new Error(`[pool] ${entity}.${field} collides with a model member; rename one`)
    }
    const answered = answers.has(field)
      ? Object.getOwnPropertyDescriptor(prototype, field)?.get
      : undefined
    if (field in prototype && answered === undefined) {
      throw new Error(`[pool] ${entity}.${field} collides with a model member; rename one`)
    }
    const property = spelling[field] ?? field
    const stored = function (this: EntityModel): unknown {
      if (field === spec.key) return this.id
      return this.storedField(property)
    }
    // Immutable identity keys need no computed boundary or observable dependency.
    // Only direct paint readers need another scalar equality boundary.
    const get =
      answered ??
      (field !== spec.key &&
      (entity === 'session' || (entity === 'issue' && ISSUE_PAINT_FIELDS.has(field)))
        ? (entity === 'session' && spec.fields[field]?.type === 'object'
            ? lazy({ equals: compareStructural })
            : lazy)(stored, {
            kind: 'getter',
            name: field,
            static: false,
            private: false,
            access: { has: (target) => field in target, get: (target) => stored.call(target) },
            addInitializer() {},
            metadata: {},
          })
        : stored)
    Object.defineProperty(prototype, field, {
      configurable: false,
      enumerable: false,
      get,
      ...(Object.hasOwn(editable, field)
        ? {
            set(this: IssueModel, value: unknown): void {
              this.update({ [field]: value } as EditPatch<'issue'>)
            },
          }
        : {}),
    })
  }
}

/** Install one getter per declared relation of `entity` on `prototype` (POD-4758). */
function installRelations(prototype: EntityModel, entity: EntityName): void {
  for (const [name, spec] of Object.entries(SCHEMA[entity].relations)) {
    if (name in prototype) {
      throw new Error(`[pool] ${entity}.${name} collides with a model member; rename one`)
    }
    const collection =
      spec.kind === 'hasMany' || (spec.kind === 'edge' && (spec.direction === 'in' || spec.many))
    if (!collection) {
      Object.defineProperty(prototype, name, {
        configurable: false,
        enumerable: false,
        get(this: EntityModel): EntityModel | typeof LOADING | null {
          const host = hostOf(this)
          // A lazy relation's target can be absent from the device: look it
          // up by the id the source names, so it answers LOADING and loads
          // (POD-7547). `one` answers only a target in memory.
          const target = spec.lazy
            ? host.relations.reference(entity, this.id, name)
            : host.relations.one(entity, this.id, name)
          return target === null ? null : objectOrLoading(host, spec.to, target)
        },
      })
      continue
    }
    // One collection class per relation, with a getter per declared subset.
    // A relation whose target is on demand reads through the target's own
    // collection for this source, from the declarations (POD-7545).
    const holding = holdingCheckFor(SCHEMA, entity, name)
    class Members extends ModelCollection {}
    const members = modelRelationRead((host: ModelHost, owner: string) =>
      host.relations.many(entity, owner, name),
    )
    const observeMembers = modelRelationRead((host: ModelHost, owner: string) =>
      host.relations.size(entity, owner, name),
    )
    for (const subset of spec.kind === 'hasMany' ? Object.keys(spec.subsets ?? {}) : []) {
      const subsetMembers = modelRelationRead((host: ModelHost, owner: string) =>
        host.relations.subset(entity, owner, name, subset),
      )
      Object.defineProperty(Members.prototype, subset, {
        configurable: false,
        enumerable: false,
        get: collectionGetter(subset, function (this: Members): ModelCollection {
          subsetMembers(this.host, this.owner)
          return new ModelCollection(this.host, spec.to, this.owner, subsetMembers, holding)
        }),
      })
    }
    Object.defineProperty(prototype, name, {
      configurable: false,
      enumerable: false,
      get: collectionGetter(name, function (this: EntityModel): ModelCollection {
        const host = hostOf(this)
        // A handle may be used only for a subset. Track its bucket without
        // copying the full history; ready/loading enumerate the requested IDs.
        observeMembers(host, this.id)
        return new Members(host, spec.to, this.id, members, holding)
      }),
    })
  }
}

/** Schema-installed collection handles use the same lifetime as @lazy
 * class fields. The handle reads live lists, rather than storing its first answer. */
function collectionGetter<T extends object, V>(name: string, get: (this: T) => V): (this: T) => V {
  return lazy<V>({ equals: compareShallow })(get, {
    kind: 'getter',
    name,
    static: false,
    private: false,
    access: { has: (target) => name in target, get: (target) => get.call(target) },
    addInitializer() {},
    metadata: {},
  })
}

export function hostOf(model: EntityModel): ModelHost {
  return (model as unknown as { readonly host: ModelHost }).host
}

/** `to:id`'s object when its row is in memory, `LOADING` while it is on its way (its load started), else null. */
function objectOrLoading(
  host: ModelHost,
  to: EntityName,
  id: string,
): EntityModel | typeof LOADING | null {
  const answer = host.model(to, id)
  return isGone(answer) ? null : answer
}

/** A live collection (Rule L). `ready` is the shallow-equal list of shared
 * models in bucket order (unordered, M3 F1) that are in memory now; `loading`
 * counts absent members and starts their loads. `members` is the truthful
 * answer: every member, or `LOADING` until the device holds them all. Retaining
 * the handle never retains a stale answer. */
export interface LazyCollection<M> {
  /** The members in memory now: holds nothing, and says nothing of the rest. */
  readonly ready: readonly M[]
  readonly loading: number
  /**
   * Every member, or `LOADING`. A holding relation (its target on demand,
   * `shared/holding-relations.ts`) holds its collection instance while this
   * is observed, asks the loader for it when it is not complete, and answers
   * `LOADING` until it is: `[]` is "complete and empty", never "not loaded".
   * An instance the device held complete keeps answering through a refresh or
   * a rebootstrap (its marker stays, stale). Offline, `LOADING` reads as
   * `offline` through `pool.collections.reading`. Any other collection answers
   * `LOADING` while a member is on its way.
   *
   * A holding relation's instance the server refused SETTLES (POD-7595):
   * `members` stays `LOADING` (what is in memory is not every member),
   * `unavailable` is true, and nothing is asked again because it is read.
   */
  readonly members: readonly M[] | typeof LOADING
  /**
   * TRACKED: the server refused what this holding relation reads for its
   * owner: `members` answers `LOADING` and will not load by itself. A view
   * shows the list as unavailable, never as loading or empty. False for any
   * other collection.
   */
  readonly unavailable: boolean
}

class ModelCollection implements LazyCollection<EntityModel> {
  constructor(
    readonly host: ModelHost,
    private readonly to: EntityName,
    /** The id of the row the collection belongs to (its subsets read under it). */
    readonly owner: string,
    private readonly memberIds: (host: ModelHost, owner: string) => Iterable<string>,
    /** Whether the device holds all a holding relation reads for an owner (POD-7545, POD-7582). */
    private readonly holding?: HoldingCheck,
  ) {}

  @lazy({ equals: compareShallow })
  get ready(): readonly EntityModel[] {
    const ready: EntityModel[] = []
    for (const id of this.memberIds(this.host, this.owner)) {
      const found = objectOrLoading(this.host, this.to, id)
      if (found !== LOADING && found !== null) ready.push(found)
    }
    return ready
  }

  @lazy
  get loading(): number {
    let loading = 0
    for (const id of this.memberIds(this.host, this.owner)) {
      if (objectOrLoading(this.host, this.to, id) === LOADING) loading += 1
    }
    return loading
  }

  @lazy({ equals: compareShallow })
  get members(): readonly EntityModel[] | typeof LOADING {
    if (this.holding !== undefined && this.holding(this.host.collections, this.owner) !== 'held')
      return LOADING
    if (this.loading > 0) return LOADING
    return this.ready
  }

  @lazy
  get unavailable(): boolean {
    return this.holding?.(this.host.collections, this.owner) === 'refused'
  }
}

type ObjectOne<E extends EntityName, R extends SingleName<E>> =
  IsLazy<E, R> extends false
    ? ModelOf[TargetOf<E, R>] | null
    : ModelOf[TargetOf<E, R>] | typeof LOADING | null

type ObjectMany<E extends EntityName, R extends CollectionName<E>> = LazyCollection<
  ModelOf[TargetOf<E, R>]
> & { readonly [S in SubsetName<E, R>]: LazyCollection<ModelOf[TargetOf<E, R>]> }

/**
 * The relation getters of `E`'s object, from the declared schema (POD-4758):
 * a single relation is the target's object, or null, or `LOADING` when the
 * relation is lazy; a collection is a `LazyCollection` with one per declared
 * subset.
 */
export type RelationGetters<E extends EntityName> = {
  readonly [R in SingleName<E>]: ObjectOne<E, R>
} & {
  readonly [R in CollectionName<E>]: ObjectMany<E, R>
}

/** The one shared issue record. Worklist presentation belongs to WorklistIssue. */
export class IssueModel extends EntityModel {
  readonly readObservation = new ReadObservation()
  /** The pool holds the issue's record (without asking for an absent one). */
  @lazy get exists(): boolean {
    return here(this.row) !== undefined
  }
  // side-state: declaration: a fixed table, never written after module initialization
  static override readonly answers: ReadonlySet<string> = new Set([
    'description',
    'brief',
    'panel',
    'activityNotes',
    'notesUpdatedAt',
  ])
  constructor(id: string, host: ModelHost) {
    super('issue', id, host)
  }

  /** Edit this issue: one transaction of the write layer's log (paint, remember, send). */
  update(patch: EditPatch<'issue'>): TxId {
    return this.host.edit('issue', this.id, patch)
  }

  // Stored fields
  override storedField(property: string): unknown {
    if (property === 'readAt') return this.host.visibleInputs.issueRead(this.id)
    const resident = omitGone(this.host.row('issue', this.id, 'mark'))
    if (resident !== LOADING) return (resident as Record<string, unknown> | undefined)?.[property]
    const row = omitGone(this.host.row('issue', this.id))
    if (row === LOADING) throw LOADING
    return (row as Record<string, unknown> | undefined)?.[property]
  }

  @lazy get authoredTitle(): string {
    return String(this.storedField('title') ?? '')
  }

  // My pin (POD-6692): my `pin` record of kind 'issue' for this task, never a
  // field of its row. Pinning on my other device moves it without a request.
  @lazy get pinned(): boolean {
    return this.host.isPinned('issue', this.id)
  }

  // The viewer's personal set (POD-6290; design §2.2): the tasks they started
  // or joined, plus the ones carrying their "assigned to you by X" row. What
  // they can see, search or open is not in it. One rule, the model package's.
  @lazy get inPersonalSet(): boolean {
    return inPersonalSet({
      joinedAt: this.storedField('joinedAt') as string | null | undefined,
      assignedAt: this.storedField('assignedAt') as string | null | undefined,
    })
  }

  // The bodies (POD-6921): text and panel items are synced records
  // of their own, keyed by the issue id, on the device only once something
  // reads them (group `body`, POD-7545); a field with no text has no record.
  // Reading one holds the issue's instance of that record and loads it, and
  // answers LOADING until the device holds it complete. A painted row (an edit
  // the log has not settled, a launch, a fixture) holds its own text, which
  // wins at once.
  /** The agent brief; absent when the issue has none; LOADING until it is on the device. */
  @lazy get brief(): string | undefined | typeof LOADING {
    const painted = this.paintedBody('brief', this.briefRecords)
    if (painted !== undefined) return painted as string
    const records = this.briefRecords.members
    return records === LOADING ? LOADING : records[0]?.text
  }
  /**
   * POD-7595 — the server refused the brief's or the description's records:
   * the field answers LOADING and will not load by itself. A view says the
   * text is unavailable, never "loading" or an empty text to edit.
   */
  @lazy get briefUnavailable(): boolean {
    return this.briefRecords.unavailable
  }
  @lazy get descriptionUnavailable(): boolean {
    return this.descriptionRecords.unavailable
  }
  @lazy get activityNotesUnavailable(): boolean {
    return this.panelStateRecords.unavailable
  }
  @lazy get panelUnavailable(): boolean {
    return (
      this.panelTodoRecords.unavailable ||
      this.panelArtifactRecords.unavailable ||
      this.panelDeferredRecords.unavailable
    )
  }
  @lazy({ equals: compareShallow }) get panelTodos(): IssuePanelTodoModel[] | typeof LOADING {
    const records = this.panelTodoRecords.members
    return records === LOADING ? LOADING : records.slice().sort(panelOrder)
  }
  @lazy({ equals: compareShallow }) get panelArtifacts():
    | IssuePanelArtifactModel[]
    | typeof LOADING {
    const records = this.panelArtifactRecords.members
    return records === LOADING ? LOADING : records.slice().sort(panelOrder)
  }
  @lazy({ equals: compareShallow }) get panelDeferred():
    | IssuePanelDeferredModel[]
    | typeof LOADING {
    const records = this.panelDeferredRecords.members
    return records === LOADING ? LOADING : records.slice().sort(panelOrder)
  }
  /** Lists contain shared models, never copied item facts. Membership and order
   * are the only inputs: toggling one todo does not replace any list. */
  @lazy get panel(): IssuePanel | typeof LOADING {
    const todos = this.panelTodos,
      artifacts = this.panelArtifacts,
      deferred = this.panelDeferred
    return todos === LOADING || artifacts === LOADING || deferred === LOADING
      ? LOADING
      : { todos, artifacts, deferred }
  }
  @lazy get activityNotes(): string | undefined | typeof LOADING {
    const records = this.panelStateRecords.members
    return records === LOADING ? LOADING : records[0]?.text
  }
  @lazy get notesUpdatedAt(): string | undefined | typeof LOADING {
    const records = this.panelStateRecords.members
    return records === LOADING ? LOADING : records[0]?.updatedAt
  }

  // Chat uploads (POD-2148): the stored copy of each file attached in one of
  // this issue's chats, by the attachment id it was staged under. The chat
  // shows a thumbnail from it once the daemon's upload sweep deleted the file.
  @lazy get chatUploads(): ReadonlyMap<string, IssuePanelArtifact> | typeof LOADING {
    const artifacts = this.panelArtifacts
    if (artifacts === LOADING) return LOADING
    const out = new Map<string, IssuePanelArtifact>()
    for (const artifact of artifacts)
      if (artifact.chatUploadId && artifact.artifactId) out.set(artifact.chatUploadId, artifact)
    return out
  }
  /**
   * A body field painted on the row, which wins. The body's relation is read
   * on every path: under a painted edit the instance stays held, so the text
   * does not flash LOADING and refetch when the edit settles; and while the
   * row itself is on its way (the read throws LOADING) the body's load joins
   * the row's batch window rather than waiting a hop for it.
   */
  private paintedBody(
    field: 'brief' | 'description',
    records: { readonly members: unknown },
  ): unknown {
    let painted: unknown
    try {
      painted = this.storedField(field)
    } catch (error) {
      if (error === LOADING) void records.members
      throw error
    }
    if (painted !== undefined) void records.members
    return painted
  }
  /** The human summary's text; empty when there is none; LOADING until it is on the device. */
  @lazy get description(): string | typeof LOADING {
    const painted = this.paintedBody('description', this.descriptionRecords)
    if (painted !== undefined) return documentText(painted)
    const records = this.descriptionRecords.members
    return records === LOADING ? LOADING : (records[0]?.text ?? '')
  }

  // The issue's own work (POD-6526): start, stop, cleanup, ship and the
  // assistant are effect records targeting it, read here on every device.
  /** The issue action asked for most recently, as its effect record. */
  @lazy get workAction(): EffectModel | undefined {
    let latest: EffectModel | undefined
    for (const effect of this.effects.ready) {
      if (!ISSUE_WORK_KINDS.has(effect.kind)) continue
      if (latest === undefined || effect.createdAt > latest.createdAt) latest = effect
    }
    return latest
  }
  /** The machine commands about this issue a person sees, newest first (POD-8015). */
  @lazy({ equals: compareShallow }) get commandStatuses(): readonly EffectModel[] {
    return commandStripRecordsOf(this.effects.ready)
  }
  /** The newest record of one machine command kind about this issue (`worktree.free`). */
  commandStatus(kind: string): EffectModel | undefined {
    return commandRecordsOf(this.effects.ready).find((record) => record.kind === kind)
  }
  /** A closed issue's own worktree can be removed; the repository's folder cannot. */
  @lazy get canRemoveWorktree(): boolean {
    return (
      isFinished(this) &&
      !this.deletedAt &&
      this.worktreePath != null &&
      this.worktreePath !== this.repoPath
    )
  }
  /** A removal is already waiting or running, including a locally queued ask. */
  @lazy get removingWorktree(): boolean {
    return this.commandStatuses.some(
      (record) =>
        (record.kind === worktreeFreeStatus.kind || record.kind === worktreeRemoveStatus.kind) &&
        record.inFlight,
    )
  }
  /** The kind of the issue action still on its way (`issue.stop`, …), if any. */
  @lazy get workPending(): string | undefined {
    const action = this.workAction
    return action?.inFlight === true ? action.kind : undefined
  }

  // Activity: raw ownership maxima from the
  // feed's session facts; they never replace the stored issue record.
  @lazy get replicaTurnFinishedAt(): string | undefined {
    return this.host.issueSessionFact(this.id, 'replicaTurnFinishedAt')
  }
  /**
   * The latest ACTIVITY time of its unarchived sessions (POD-8048): what picks the most recent
   * spin-off tip. The replica covers stopped sessions. The policy keeps running ones in memory.
   */
  @lazy get tipActivityAt(): string | undefined {
    let latest = this.host.issueSessionFact(this.id, 'tipActivityAt')
    for (const session of this.sessions.ready) {
      if (session.archived) continue
      const at = session.activityAt
      if (at && (latest === undefined || at > latest)) latest = at
    }
    return latest
  }
  // Links: exit evidence is an addressed source read, never a neighbour map.
  @lazy get exitKind(): ReferentExit | undefined {
    return this.host.issueExitKind(this.id)
  }
  /** The issue's relations, one group per kind. LOADING until the device
   * holds the issues that depend on it (`pageDependents`, a holding relation
   * on the incoming edges, POD-7582) and each of them is here (POD-7579). */
  @lazy get relationGroups(): ReturnType<typeof groupRelations> | typeof LOADING {
    const dependents = this.heldDependents
    if (dependents === LOADING) return LOADING
    return groupRelations({
      deps: (this.storedField('deps') ?? []) as Parameters<typeof groupRelations>[0]['deps'],
      dependents: dependents as Parameters<typeof groupRelations>[0]['dependents'],
    })
  }
  /** Every edge into the issue with its type, sorted by source, through the
   * holding read of the edges into it (`pageDependents`, POD-7582): LOADING
   * until the device holds them and each source is here. A tree the issue is
   * in brings them (POD-7580), so a sub-task row of a page that holds its
   * tree asks nothing of its own (POD-7611). */
  @lazy({ equals: compareStructural })
  get heldDependents(): readonly { id: string; type: string }[] | typeof LOADING {
    const sources = this.pageDependents.members
    if (sources === LOADING) return LOADING
    const dependents: { id: string; type: string }[] = []
    for (const { id } of [...sources].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      const row = omitGone(this.host.row('issue', id)) as LoadedRow<SliceIssue>
      if (row === LOADING) return LOADING
      for (const dep of row?.deps ?? [])
        if (dep.id === this.id) dependents.push({ id, type: dep.type })
    }
    return dependents
  }

  // Readiness: only the defer deadline depends on the pool clock.
  @lazy get deferred(): boolean {
    const until = this.storedField('deferUntil')
    if (until === DEFER_NEXT_MESSAGE) return true
    const deadline = Date.parse(String(until ?? ''))
    return Number.isFinite(deadline) && !this.host.inputs.reached(deadline)
  }
  @lazy get ready(): boolean {
    return (
      !this.storedField('blocked') &&
      !this.deferred &&
      !isFinished({
        stage: this.storedField('stage') as string,
        closedReason: this.storedField('closedReason') as string | null | undefined,
      })
    )
  }

  // Close: one question per field; counts borrow the maintained data layer.
  @lazy get closeNeedsHuman(): boolean {
    return Boolean(this.storedField('needsHuman'))
  }
  @lazy get closeQuestion(): string | undefined {
    return (this.storedField('asked') as { question?: string } | undefined)?.question
  }
  @lazy get closeGit(): IssueCloseScalarSubject['git'] {
    const git = this.storedField(
      'gitState',
    ) as import('@podium/client-core/values').IssueCloseSubject['gitState']
    return git
      ? {
          dirty: git.dirtyOwn ?? (!git.shared && !git.fallback ? git.dirtyFiles : 0),
          delivery: git.shared ? (git.commits?.length ?? 0) : (git.ahead ?? 0),
          shared: !!git.shared,
          merged: git.merged,
        }
      : undefined
  }
  get closeMembers(): IssueCloseMemberCounts {
    return this.host.queries.issueCloseCounts(this.id)
  }
  /** Children and done children over all history, from the stubs (POD-7088). */
  get childProgress(): IssueChildCounts | typeof LOADING {
    return this.host.queries.issueChildCounts(this.id)
  }
  /** Throws LOADING until the stubs answer; readers settle it. */
  get closeChildren(): IssueChildCounts {
    const value = this.childProgress
    if (value === LOADING) throw LOADING
    return value
  }
  /** Existing scalar consumers share the raw member fact, without another cache. */
  get sessionSummary() {
    return this.memberSummary
  }

  // Stored fields and presence
  /** The issue's row as the pool holds it; undefined while it is on its way. */
  private readFacts(): SliceIssue | undefined {
    const resident = omitGone(this.host.row('issue', this.id, 'mark'))
    if (resident !== LOADING) return resident as SliceIssue | undefined
    const row = omitGone(this.host.row('issue', this.id))
    return row === LOADING ? undefined : (row as SliceIssue | undefined)
  }

  @lazy get excluded(): boolean {
    const row = this.readFacts()
    return row !== undefined && isExcluded(row)
  }

  @lazy get inMemory(): boolean {
    return this.host.resident('issue', this.id) === 'resident'
  }
  /** Where the issue stands: here, on its way (its load started), or absent. */
  @lazy get residence(): Residence {
    return this.host.resident('issue', this.id)
  }
  @lazy get finished(): boolean | undefined {
    const row = this.readFacts()
    return row === undefined ? undefined : isFinished(row)
  }
  @lazy get awaitingMerge(): boolean {
    const row = this.readFacts()
    return row !== undefined && awaitingMergeOf(row)
  }
  @lazy get pendingDecision(): 'merge' | 'review' | null {
    const row = this.readFacts()
    return row ? issuePendingDecision(row as unknown as IssueNavigationModel) : null
  }
  @lazy get updatedMs(): number | null {
    return parseMs(this.readFacts()?.updatedAt)
  }
  /** When the viewer last sent a message to it or to a session on it (POD-9612). */
  @lazy get lastSentMs(): number | undefined {
    return parseMs(this.storedField('lastSentAt') as string | null | undefined) ?? undefined
  }
  @lazy get finishedMs(): number {
    const row = this.readFacts()
    return parseMs(row?.closedAt ?? row?.updatedAt) ?? 0
  }

  // Links and reference: independent of any screen's row label or nesting
  /** The issue's number, read from its row. */
  @lazy get displayRef(): string {
    const seq = this.readFacts()?.seq
    return seq === undefined ? '' : displayRefOf(seq, this.prefix)
  }
  @lazy get repoTarget(): string | null {
    return repoTargetPartOf(this.host.inputs, this.id)
  }
  @lazy get prefix(): string | null {
    return prefixPartOf(this.host.inputs, this.repoTarget)
  }
  @lazy get originRef(): string | null {
    return originRefPartOf(this.host.inputs, this.id)
  }
  @lazy get parentRef(): string | null {
    return this.readFacts()?.parentId || null
  }
  get formalParent(): string | null {
    return this.host.formalParent(this.id)
  }
  /** The parent is archived or deleted (`CloseFacts.parentGone`). */
  @lazy get parentGone(): boolean {
    const parentId = this.parentRef
    if (parentId === null) return false
    // Pool filing observes this after a view closes: a maintenance read
    // must neither request the parent nor inherit the view's lookup hold.
    const parent = omitGone(this.host.row('issue', parentId, 'mark'))
    if (parent === LOADING || parent === undefined) return false
    const { archived, deletedAt } = parent as Pick<SliceIssue, 'archived' | 'deletedAt'>
    return archived === true || deletedAt != null
  }

  private readOwnFacts(): OwnFacts {
    return ownFactsOf(this.host.rollupInputs.loadedIssue(this.id))
  }

  // Presence: archive/deletion is independent of the sidebar's `placed` rule.
  @lazy
  get visible(): boolean {
    const row = omitGone(this.host.row('issue', this.id))
    if (row === LOADING) throw LOADING
    return Boolean(row && !(row as SliceIssue).archived && !(row as SliceIssue).deletedAt)
  }

  @lazy
  get live(): boolean {
    const sessions = this.sessions
    let live = false,
      pending = sessions.loading > 0
    for (const session of sessions.ready) {
      try {
        live ||= session.open
      } catch (error) {
        if (error !== LOADING) throw error
        pending = true
      }
    }
    if (!live && pending) throw LOADING
    return live
  }

  @lazy
  get hasLead(): boolean {
    const row = omitGone(this.host.row('issue', this.id))
    if (row === LOADING) throw LOADING
    const id = (row as { coordinatorSessionId?: string } | undefined)?.coordinatorSessionId
    if (!id) return false
    for (const member of this.host.relations.many('issue', this.id, 'sessions')) {
      if (member === id) {
        const session = this.host.sessionObject(id)
        return session.onRoster && session.open
      }
    }
    return false
  }

  // Launch history: a stage, checkout, or present agent proves work has begun.
  @lazy
  get workBegun(): boolean {
    if (
      this.worktreePath ||
      this.stage === 'planning' ||
      this.stage === 'in_progress' ||
      this.stage === 'review'
    )
      return true
    const ids = this.host.sessionSeatIds('pageSessions', this.id, false)
    if (ids === LOADING) throw LOADING
    let pending = false
    for (const id of ids) {
      try {
        if (this.host.sessionObject(id).open) return true
      } catch (error) {
        if (error !== LOADING) throw error
        pending = true
      }
    }
    if (pending) throw LOADING
    return false
  }

  // Session target: where "go to session" lands for this task.
  /** This task's own visible live seat, in the dock roster's contract order:
   * the coordinator when it is one of them, else the most recently active
   * (ties keep the collapse order). A seat
   * still loading is skipped until it lands. Undefined without a visible seat.
   * LOADING until the device holds the issue's tree: held from its top-level
   * issue, one instance for the whole parent chain, it comes with every
   * visible seat (`DECK_SESSION_WHERE`), parked ones included, and never with
   * archived history (POD-7579). So the seats in memory (`ready`) are every
   * seat it reads, without holding the history (POD-7580). */
  @lazy
  get liveSeatId(): string | undefined {
    const coordinator = this.storedField('coordinatorSessionId')
    if (!this.host.collections.treeHeld(this.id)) throw LOADING
    let best: { id: string; at: string } | null = null
    for (const { id } of this.pageSessions.unarchived.ready) {
      if (this.host.queries.collapsed(id)) continue
      const session = this.host.sessionObject(id)
      let at: string
      try {
        if (session.status === 'exited') continue
        if (id === coordinator) return id
        at = session.activityAt
      } catch (error) {
        if (error !== LOADING) throw error
        continue
      }
      const order = best ? at.localeCompare(best.at) : 1
      if (
        order > 0 ||
        (order === 0 &&
          best &&
          this.host.queries.orderKey(id).localeCompare(this.host.queries.orderKey(best.id)) < 0)
      )
        best = { id, at }
    }
    return best?.id
  }

  /** The nearest task up the raw parent chain, this one first, whose live seat
   * covers it: a subtask is usually worked in its parent's session. The walk
   * stops at an ancestor that is not loaded, and on a cyclic chain. */
  @lazy
  get seatHolderId(): string | null {
    const seen = new Set<string>()
    for (
      let id: string | null = this.id;
      id && !seen.has(id);
      id = this.host.relations.one('issue', id, 'treeParent')
    ) {
      seen.add(id)
      if (this.host.resident('issue', id) !== 'resident') return null
      if (this.host.issueObject(id).liveSeatId) return id
    }
    return null
  }

  // Links: raw page membership includes history and resume twins.
  get memberCount(): number {
    return this.host.relations.size('issue', this.id, 'pageSessions')
  }

  @lazy({ equals: compareStructural })
  get memberSessionIds(): ReturnType<typeof asSessionId>[] {
    return this.pageSessions.ready.map((session) => asSessionId(session.id)).sort()
  }

  // History: scalar session fields stop display-only changes at each member.
  @lazy({ equals: compareStructural })
  get memberSummary(): { total: number; byPhase: Record<string, number> } {
    const present = this.presentMemberPhases,
      archived = this.archivedMemberPhases
    if (present === LOADING || archived === LOADING) throw LOADING
    const phases = new Map(present)
    for (const [phase, value] of archived) {
      const previous = phases.get(phase)
      phases.set(
        phase,
        previous
          ? {
              count: previous.count + value.count,
              first: previous.first < value.first ? previous.first : value.first,
            }
          : value,
      )
    }
    const byPhase: Record<string, number> = {}
    let total = 0
    for (const [phase, value] of [...phases].sort((a, b) => (a[1].first < b[1].first ? -1 : 1))) {
      byPhase[phase] = value.count
      total += value.count
    }
    return { total, byPhase }
  }

  /** Present non-shell members, by session id: unarchived, held by the pool
   * (no load), and not folded into a resumed twin. A heartbeat never re-sorts this list. */
  @lazy({ equals: compareShallow })
  get presentMembers(): readonly SessionModel[] {
    const present: SessionModel[] = []
    for (const id of [...this.livePageSessionIds()].sort()) {
      const session = this.host.sessionObject(id)
      if (session.known && !this.host.queries.collapsed(id)) present.push(session)
    }
    return present
  }

  // Read state includes archived sessions. The replica covers stored history,
  // even collapsed twins. The seat summary follows the live feed without a fetch.
  @lazy get latestTurnFinishedMs(): number | null {
    const stored = parseMs(this.replicaTurnFinishedAt)
    const inputs = this.host.visibleInputs
    const latest = inputs.seatSummary
      ? inputs.seatList(this.id).length === 0
        ? null
        : inputs.seatSummary(this.id).turnFinishedMs
      : this.memberLatestTurnMs
    return latest === null ? stored : stored === null ? latest : Math.max(stored, latest)
  }

  @lazy get unread(): boolean {
    const row = this.readFacts()
    if (row === undefined || row.deletedAt) return false
    if (this.readObservation.blocked) return true
    if (this.readObservation.viewing) return false
    const durable = this.host.visibleInputs.issueRead(this.id)
    const seen = this.readObservation.seenAt
    const read = parseMs(seen && (!durable || seen > durable) ? seen : durable)
    if (read === null) return true
    const updated = this.updatedMs
    if (updated !== null && updated > read) return true
    const finished = this.latestTurnFinishedMs
    return finished !== null && finished > read
  }

  @lazy
  get memberLatestTurnMs(): number {
    const present = this.presentMemberTurnMs,
      archived = this.archivedMemberTurnMs
    if (present === LOADING || archived === LOADING) throw LOADING
    return Math.max(present, archived)
  }

  // Archive contributions stay observed independently: a live heartbeat or
  // phase change never walks the issue's unchanged historical members.
  @lazy private get presentMemberPhases() {
    return this.readMemberPhases(false)
  }
  @lazy private get archivedMemberPhases() {
    return this.readMemberPhases(true)
  }
  @lazy private get presentMemberTurnMs() {
    return this.readMemberTurnMs(false)
  }
  @lazy private get archivedMemberTurnMs() {
    return this.readMemberTurnMs(true)
  }

  private readMemberPhases(
    archived: boolean,
  ): ReadonlyMap<string, { count: number; first: string }> | typeof LOADING {
    const ids = this.host.sessionSeatIds('pageSessions', this.id, archived)
    if (ids === LOADING) return LOADING
    const phases = new Map<string, { count: number; first: string }>()
    let pending = false
    for (const id of ids) {
      const session = this.host.sessionObject(id)
      try {
        if (!session.exists) continue
        const phase = countedWord(session.standing)
        const previous = phases.get(phase)
        phases.set(
          phase,
          previous
            ? { count: previous.count + 1, first: previous.first < id ? previous.first : id }
            : { count: 1, first: id },
        )
      } catch (error) {
        if (error !== LOADING) throw error
        pending = true
      }
    }
    return pending ? LOADING : phases
  }

  private readMemberTurnMs(archived: boolean): number | typeof LOADING {
    const ids = this.host.sessionSeatIds('pageSessions', this.id, archived)
    if (ids === LOADING) return LOADING
    let latest = -Infinity,
      pending = false
    for (const id of ids) {
      try {
        const at = this.host.sessionObject(id).turnFinishedMs
        if (at !== null && at > latest) latest = at
      } catch (error) {
        if (error !== LOADING) throw error
        pending = true
      }
    }
    return pending ? LOADING : latest
  }

  /** Whether one of its sessions works: the raw execution fact, so an offer
   * does not hide ongoing computation. A working session is live, and the
   * policy (`session.live`) holds every live one, so the sessions in memory
   * (`ready`) answer it without holding the issue's history (POD-7580). */
  @lazy get missionWorking(): boolean {
    for (const session of this.sessions.ready) if (session.executing) return true
    return false
  }

  /** Birth references survive rehoming. Intermediate attachments (A → B → C)
   * are not retained in this model, so a backlog B can return to "to do". */
  @lazy get missionBucket(): MissionTaskBucket | null {
    const bucket = missionTaskBucket(this, false, false)
    if (bucket === null || bucket === 'done' || bucket === 'working') return bucket
    return missionTaskBucket(
      this,
      this.host.relations.size('issue', this.id, 'bornSessions') > 0 ||
        this.host.relations.size('issue', this.id, 'sessions') > 0,
      this.missionWorking,
    )
  }

  // Task progress: formal descendants, independent of sidebar/mission placement.
  /** Over all history from the stubs; throws LOADING until they answer (`childProgress`). */
  get childCount(): number {
    return this.closeChildren.childCount
  }

  get childDoneCount(): number {
    return this.closeChildren.childDoneCount
  }

  /** Its confirmed computing agents. A working session is live, and the
   * policy (`session.live`) holds every live one, so memory answers it whole
   * (POD-7581). Read the generated resident subset without holding session
   * history or gating on a raw member count (POD-7611). */
  get confirmedWorkingAgents(): number {
    return this.confirmedWorkerCount
  }

  @lazy
  private get confirmedWorkerCount(): number {
    let count = 0
    for (const session of this.pageSessions.unarchived.ready) if (session.confirmedWorking) count++
    return count
  }

  /** Unarchived page members from the declared live subset: archived history
   * is never visited, however long it grows. */
  private livePageSessionIds(): Iterable<string> {
    return this.host.relations.subset('issue', this.id, 'pageSessions', 'unarchived')
  }

  get taskProgress(): TaskProgress | null {
    return this.childCount ? this.descendantTaskProgress : null
  }

  @lazy({ equals: compareStructural })
  private get descendantTaskProgress(): TaskProgress | null {
    return this.host.collections.available ? this.stubTaskProgress() : this.residentTaskProgress()
  }

  /**
   * POD-7581: every descendant over all history, from the stubs (resident
   * rows first), with the same stops: archived, deleted and draft issues are
   * neither counted nor descended. No row is held or loaded. Live agents are
   * read only on issues in memory: a live session is always held, and it
   * comes with its issue.
   */
  private stubTaskProgress(): TaskProgress | null {
    let total = 0,
      done = 0,
      liveAgents = 0
    const top = this.host.collections.childIds(this.id)
    if (top === LOADING) throw LOADING
    const seen = new Set([this.id]),
      stack = [...top]
    while (stack.length) {
      const id = stack.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      const stub = here(this.host.stub(id))
      if (!stub || stub.archived || stub.deletedAt || stub.isDraftVessel) continue
      total++
      if (isFinished(stub)) done++
      if (omitGone(this.host.row('issue', id, 'mark')) !== LOADING)
        liveAgents += this.host.issueObject(id).confirmedWorkingAgents
      const children = this.host.collections.childIds(id)
      if (children === LOADING) throw LOADING
      stack.push(...children)
    }
    return total ? { total, done, liveAgents } : null
  }

  /** A fixture without a device store: the rows it supplies are all there is. */
  private residentTaskProgress(): TaskProgress | null {
    let total = 0,
      done = 0,
      liveAgents = 0
    const seen = new Set([this.id]),
      stack = [...this.host.relations.many('issue', this.id, 'treeChildren')]
    while (stack.length) {
      const id = stack.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      const row = omitGone(this.host.row('issue', id)) as LoadedRow<SliceIssue>
      if (row === LOADING) throw LOADING
      if (!row || row.archived || row.deletedAt || row.isDraftVessel) continue
      total++
      if (isFinished(row)) done++
      liveAgents += this.host.issueObject(id).confirmedWorkingAgents
      stack.push(...this.host.relations.many('issue', id, 'treeChildren'))
    }
    return total ? { total, done, liveAgents } : null
  }

  // Links: all reverse dependency edges, including their declared type.
  get dependents(): readonly { id: string; type: string }[] {
    return this.host.relations.size('issue', this.id, 'pageDependents')
      ? this.dependencySources
      : EMPTY_DEPENDENTS
  }

  @lazy({ equals: compareStructural })
  private get dependencySources(): readonly { id: string; type: string }[] {
    const result: { id: string; type: string }[] = []
    for (const id of [...this.host.relations.many('issue', this.id, 'pageDependents')].sort()) {
      const row = omitGone(this.host.row('issue', id)) as LoadedRow<SliceIssue>
      if (row === LOADING) throw LOADING
      for (const dep of row?.deps ?? []) if (dep.id === this.id) result.push({ id, type: dep.type })
    }
    return result
  }

  // ------------------------------------------------------ resident decision facts

  get ownFacts(): Omit<OwnFacts, 'order'> {
    const model = this
    return {
      get state() {
        return model.ownState
      },
      get finished() {
        return model.ownFactFinished
      },
      get decision() {
        return model.ownFactDecision
      },
      get requests() {
        return model.ownFactRequests
      },
      get continuedByField() {
        return model.ownFactContinuedByField
      },
      get updatedAt() {
        return model.ownFactUpdatedAt
      },
      get closedAt() {
        return model.ownFactClosedAt
      },
      get coordinatorSessionId() {
        return model.ownFactCoordinatorSessionId
      },
    }
  }

  @lazy
  private get ownState(): OwnFacts['state'] {
    const state = this.host.resident('issue', this.id)
    return state === 'resident' ? 'ready' : state === 'loading' ? 'cold' : 'unknown'
  }

  @lazy
  private get ownFactFinished(): OwnFacts['finished'] {
    return this.ownState === 'ready' && (this.finished ?? false)
  }

  @lazy
  private get ownFactDecision(): OwnFacts['decision'] {
    return this.readOwnFacts().decision
  }

  @lazy
  private get ownFactRequests(): OwnFacts['requests'] {
    return this.readOwnFacts().requests
  }

  @lazy
  private get ownFactContinuedByField(): OwnFacts['continuedByField'] {
    return this.readOwnFacts().continuedByField
  }

  @lazy
  private get ownFactUpdatedAt(): OwnFacts['updatedAt'] {
    const row = this.host.rollupInputs.loadedIssue(this.id)
    return row === LOADING || row === undefined ? undefined : row.updatedAt
  }

  @lazy
  private get ownFactClosedAt(): OwnFacts['closedAt'] {
    const row = this.host.rollupInputs.loadedIssue(this.id)
    return row === LOADING || row === undefined ? undefined : row.closedAt
  }

  @lazy
  private get ownFactCoordinatorSessionId(): OwnFacts['coordinatorSessionId'] {
    const row = this.host.rollupInputs.loadedIssue(this.id)
    return row === LOADING || row === undefined ? undefined : row.coordinatorSessionId
  }
}

/** THE session: its row, and what its issues read of it. */
export class SessionModel extends EntityModel {
  readonly readObservation = new ReadObservation()
  // side-state: declaration: a fixed table, never written after module initialization
  static override readonly answers = new Set([
    'archived',
    'agentKind',
    'unread',
    'cwd',
    'issueId',
    'machineId',
    'status',
    'messageDraft',
    'concertmasterAskedAt',
    'concertmasterAskCount',
    'agentState',
    'activityAt',
    'turnFinishedAt',
  ])

  constructor(id: string, host: ModelHost) {
    super('session', id, host)
  }

  /**
   * When this Concertmaster's oldest open ask was opened (POD-7536), and only
   * while the `concertmaster` feature is on: the attention rules read it as
   * the session waiting for its person, so with the feature off an ask nobody
   * can see raises nothing.
   */
  @lazy get concertmasterAskedAt(): string | undefined {
    const at = this.storedField('concertmasterAskedAt')
    if (typeof at !== 'string' || at === '') return undefined
    return featureEnabled(this.host, 'concertmaster') ? at : undefined
  }

  /**
   * How many of this Concertmaster's asks are open (POD-7705), under the same
   * feature gate as {@link concertmasterAskedAt}: 0 with the feature off or
   * no ask open. Its sidebar row counts them ("2 things need you").
   */
  @lazy get concertmasterAskCount(): number {
    const count = this.storedField('concertmasterAskCount')
    if (typeof count !== 'number' || count <= 0) return 0
    return featureEnabled(this.host, 'concertmaster') ? count : 0
  }

  /** A failed launch on the person's too-old binary can explicitly install Podium's side. */
  @lazy get installRecoveryHarness() {
    if (this.exitCode !== -1 || !this.machineId || !isBuiltinHarnessKind(this.agentKind))
      return undefined
    const machine = here(this.host.model('machine', this.machineId))
    const harness = machine?.harnessInstalls.find((row) => row.kind === this.agentKind)
    return harness?.tooOld ? harness : undefined
  }

  // Chat facts: each reader observes only the field it shows.
  /** What the machine this session runs on is called; undefined for a session without one. */
  @lazy get homeMachineName(): string | undefined {
    const machine = this.machineId ? here(this.host.model('machine', this.machineId)) : undefined
    return machine?.name || this.machineName || undefined
  }
  /**
   * Why the messages from before this session's stored ones are missing (POD-9195); undefined
   * when none are, and while it is not known whether its machine is online. The chat adds what it
   * has loaded (`ConversationService.olderMessages`).
   */
  @lazy get olderMessages(): SessionOlderMessages | undefined {
    if (this.agentKind === 'shell' || !this.machineId) return undefined
    const state = this.historyState
    if (state === 'cannot-join') return 'lost'
    if (state) return undefined
    const machine = this.host.model('machine', this.machineId)
    if (machine === LOADING) return undefined
    if (isGone(machine) || machine.revokedAt) return 'machine-gone'
    if (machine.isSandbox && !machine.online) return undefined
    if (this.historyProblem) return this.historyProblem as SessionOlderMessages
    if (!machine.onlineKnown) return undefined
    return isMachineOfflineForLiveTerminal(machine) ? 'machine-offline' : 'loading'
  }
  /**
   * WHAT ITS AGENT DOES NOW (POD-9450): the activity feed's entry while the session runs, live or
   * as last heard, and its record once it stopped (`agentNowOf`). With {@link standing} and
   * {@link turnFinishedAt}, the only answers taken from the feed's state; every other field and
   * screen reads one of them. A tracked read holds the feed, one subscription for every session.
   */
  @lazy({ equals: compareStructural }) get agentNow(): AgentNow {
    const { status } = this
    const runs = status === 'live' || status === 'starting'
    return agentNowOf(
      { status, agentState: this.storedField('agentState') as SessionView['agentState'] },
      runs ? this.liveReadings?.sessionActivityOf(this.id) : undefined,
    )
  }
  /** {@link agentNow}'s state, under the name the shared rules read it by. */
  get agentState(): SessionView['agentState'] {
    return this.agentNow.state
  }
  /** Whether {@link agentState} is current, or only the last thing heard. */
  @lazy get agentStateLive(): boolean {
    return this.agentNow.live
  }
  /** When its last turn ended by itself or failed (ISO 8601); never one the person stopped. */
  @lazy get turnFinishedAt(): string | null {
    return this.agentNow.state?.turnFinishedAt ?? null
  }
  @lazy get agentStateName() {
    return this.agentState?.state
  }
  @lazy get agentSince(): string | undefined {
    return this.agentState?.since
  }
  @lazy({ equals: compareStructural }) get agentError() {
    return this.agentState?.error
  }
  @lazy({ equals: compareStructural }) get agentNeed() {
    return this.agentState?.need
  }
  /** The agents of its own that still work after its turn ended; 0 while a turn runs. */
  @lazy get agentHelperCount(): number {
    return this.agentState?.waitingOn?.agents ?? 0
  }
  /** The turn the agent state belongs to, as the daemon marked it (POD-6397). */
  @lazy get turnStartedAt(): string | undefined {
    return this.agentState?.turnStartedAt
  }
  /**
   * The Stop asked for most recently on this session: its `session.interrupt` command's record
   * (POD-6397, POD-8016), whose words are the shared declaration's (`statusText`).
   */
  @lazy get interrupt(): EffectModel | undefined {
    return this.commandStatus(SESSION_INTERRUPT_KIND)
  }
  /** The machine commands about this session a person sees, newest first (POD-8015). */
  @lazy({ equals: compareShallow }) get commandStatuses(): readonly EffectModel[] {
    // Stop has one home above the input, in both chat and terminal views. Its
    // historical outcome must not reappear in the header after that notice clears.
    return commandStripRecordsOf(this.effects.ready).filter(
      (record) => record.kind !== SESSION_INTERRUPT_KIND,
    )
  }
  /** The newest record of one machine command kind about this session. */
  commandStatus(kind: string): EffectModel | undefined {
    return commandRecordsOf(this.effects.ready).find((record) => record.kind === kind)
  }
  /** A Stop is on its way: waiting to start, or waiting for its turn to end. */
  @lazy get interrupting(): boolean {
    return this.interrupt?.inFlight === true
  }
  /**
   * The Stop failed, expired or lost track while the turn it named still runs:
   * when the app offers Kill (POD-6397). A later turn, idle, or work observed
   * after the outcome makes that outcome obsolete, even within the same turn.
   */
  @lazy get interruptStuck(): boolean {
    const stop = this.interrupt
    if (
      stop === undefined ||
      !stop.unsuccessful ||
      (this.status !== 'live' && this.status !== 'starting') ||
      !turnOpen(this.agentState)
    )
      return false
    const turn = (stop.input as { turn?: unknown } | null | undefined)?.turn
    if (typeof turn === 'string' && turn !== this.turnStartedAt) return false
    const outcomeAt = Date.parse(stop.updatedAt)
    // These are times of observed work, including last-known activity: losing
    // the connection does not make an older failure relevant again.
    if (
      (this.agentStateName === 'working' && Date.parse(this.agentSince ?? '') > outcomeAt) ||
      (this.activityTimeMs ?? 0) > outcomeAt
    )
      return false
    return true
  }

  /** The `session.launch` record that started this session, the latest when
   *  there are several (POD-6408). */
  @lazy get launch(): EffectModel | undefined {
    let latest: EffectModel | undefined
    for (const effect of this.effects.ready) {
      if (effect.kind !== SESSION_LAUNCH_KIND) continue
      if (latest === undefined || effect.createdAt > latest.createdAt) latest = effect
    }
    return latest
  }
  /**
   * Why this session's start was refused for its credential (credential
   * management §9), read from its launch record's error CODE, never from the
   * sentence: the session that never started says why and offers the way out.
   * Undefined for any other failure, and for a start that ran.
   */
  @lazy get launchRefusal(): AccessRefusal | undefined {
    const launch = this.launch
    return launch?.status === 'failed' ? credentialRefusalOfCode(launch.error?.code) : undefined
  }

  /** The model or effort change asked for most recently on this session, as
   *  its effect record (POD-6523): its patch while it waits, the driver's
   *  answer once it ends. */
  @lazy get configureChange(): EffectModel | undefined {
    let latest: EffectModel | undefined
    for (const effect of this.effects.ready) {
      if (effect.kind !== SESSION_CONFIGURE_KIND) continue
      if (latest === undefined || effect.createdAt > latest.createdAt) latest = effect
    }
    return latest
  }

  /** The move to another machine asked for most recently on this session, as
   *  its effect record (POD-6422): where it goes while it waits, the new
   *  working directory or why it did not move once it ends. */
  @lazy get handoff(): EffectModel | undefined {
    let latest: EffectModel | undefined
    for (const effect of this.effects.ready) {
      if (effect.kind !== SESSION_HANDOFF_KIND) continue
      if (latest === undefined || effect.createdAt > latest.createdAt) latest = effect
    }
    return latest
  }
  /** A failed move is visible on the source, including a move requested from another device. */
  @lazy({ equals: compareStructural }) get handoffFailure():
    | { id: string; message: string }
    | undefined {
    const move = this.handoff
    const message = move?.error?.message
    return move?.unsuccessful && message ? { id: move.id, message } : undefined
  }
  /** What the last move left behind, or the branch it gave this session's work (POD-9482). */
  @lazy({ equals: compareStructural }) get handoffNotice():
    | { id: string; message: string }
    | undefined {
    const move = this.handoff
    const message = (move?.result as { notice?: unknown } | null | undefined)?.notice
    return move?.status === 'succeeded' && typeof message === 'string'
      ? { id: move.id, message }
      : undefined
  }
  /** The machine a move still on its way is taking this session to: from the
   *  press, before the server paints its own overlay (`handoffTarget`). */
  @lazy get handingOffTo(): string | undefined {
    const move = this.handoff
    if (move?.inFlight !== true) return undefined
    const machineId = (move.input as { machineId?: unknown } | null | undefined)?.machineId
    return typeof machineId === 'string' ? machineId : undefined
  }

  // Stored session document, published by Draft Sync v2 rather than the meta feed.
  @lazy get messageDraft(): string {
    return this.host.sessionDrafts?.get(asSessionId(this.id)) ?? ''
  }
  @action setMessageDraft(text: string): void {
    this.host.sessionDrafts?.set(asSessionId(this.id), text)
  }

  // Placement and lifecycle: one scalar per question. A heartbeat replaces the
  // row with only activity changed; these answers stay equal, so their readers
  // (pane stamp, dock routing, dock shell lifecycle) do not run again.
  @lazy get cwd(): string {
    return this.storedField('cwd') as string
  }
  @lazy get issueId(): SessionView['issueId'] {
    return this.storedField('issueId') as SessionView['issueId']
  }
  @lazy get machineId(): SessionView['machineId'] {
    return this.storedField('machineId') as SessionView['machineId']
  }
  @lazy get status(): SessionView['status'] {
    return this.storedField('status') as SessionView['status']
  }
  /** A parked cloud conversation stays writable. The machine's power row
   * supplies the label even while its daemon has no live connection. */
  @lazy get cloudSleepState() {
    const machine = this.machineId ? here(this.host.model('machine', this.machineId)) : undefined
    return (
      machine &&
      cloudSleepState(machine.cloud, machine.online && machine.availability?.daemon !== false)
    )
  }

  /**
   * Running, and its machine is known to be offline right now (ADR 12 D1,
   * POD-6646): a condition read from this user's LiveStore, never a stored
   * status. Before the machine's first reading it is unknown, and unknown is
   * not reconnecting. The standing still needs a known live link to count work.
   */
  @lazy get reconnecting(): boolean {
    return isSessionReconnecting(this.status, this.machineOnline) && !this.cloudSleepState
  }

  @lazy get machineOnline(): boolean | undefined {
    return this.machineId ? this.host.live?.onlineOf(this.machineId) : undefined
  }

  /**
   * When the machine was last heard from: the moment the server lost it. Without that (the server
   * started later, or this app lost its own connection) the newest sign of it: its last connect, this
   * session's last activity, or the start of the state it reported last.
   */
  @lazy get machineLastSeenAt(): string {
    const reading = this.machineId
      ? this.host.live?.machineConditions.get(this.machineId)
      : undefined
    const condition = reading && lastValue(reading)
    if (condition?.online === false && condition.since) return condition.since
    return [condition?.lastSeenAt, this.agentSince].reduce<string>(
      (newest, at) => (at && at > newest ? at : newest),
      this.activityAt,
    )
  }

  @lazy get messageWaiting(): boolean {
    return messageWaiting(this)
  }

  // Live readings (POD-6764): conditions from this user's LiveStore, never
  // stored fields. A tracked read holds the session's topic while it is
  // watched. Before the first reading each is unknown (undefined), and a
  // reading that went stale keeps its last value for the next frame.
  /**
   * Where this session's live readings come from: none while it is a spawn
   * placeholder (POD-6854). The server has no row for a placeholder's id yet,
   * so it refuses the session's topics, and a refused key is asked again only
   * after a reconnect. Holding nothing until the row lands sends the first
   * subscribe when the server can answer it, which is also when the terminal
   * mount is released (`paneSpawnConfirmed` reads the same set).
   */
  @lazy private get liveReadings(): LiveStore | undefined {
    return this.host.spawnPlaceholders()?.has(this.id) ? undefined : this.host.live
  }
  /**
   * This session's activity reading (POD-8049): its entry of the activity feed, which reading
   * holds the feed (one subscription for every running session); else the per-session
   * `session.activity` reading when something else watches it (read without adding demand). A
   * known one wins over an unknown one. Undefined while nothing has arrived.
   */
  @lazy get activityReading(): Reading<SessionActivityTime> | undefined {
    const live = this.liveReadings
    if (!live) return undefined
    const feed = live.sessionActivityOf(this.id)
    if (feed?.known) return feed
    const topic: Reading<SessionActivityTime> | undefined = live
      .readingsOf('session.activity')
      .get(this.id)
    if (topic?.known) return topic
    return feed ?? topic
  }
  /** List order and shown ages use the feed while running and the record after a stop. */
  @lazy get activityAt(): string {
    const { status } = this
    return sessionActivityAtOf(
      status,
      this.storedField('activityAt') as string | undefined,
      status === 'live' || status === 'starting'
        ? this.liveReadings?.sessionActivityOf(this.id)
        : undefined,
    )
  }
  @lazy get activityTimeMs(): number | null {
    return parseMs(this.activityAt)
  }
  /** Writing to its terminal now. Only a running session is asked: a stopped
   *  one is not busy. Busy only from a KNOWN activity reading (POD-8049: the
   *  feed's entry, else a watched `session.activity`): while the machine is
   *  offline the last value is last known, and busy is undefined. A list of
   *  running sessions holds the one feed, no per-session topic. */
  @lazy get busy(): boolean | undefined {
    const status = this.status
    if (status !== 'live' && status !== 'starting') return false
    const reading = this.activityReading
    return reading?.known ? reading.value.busy : undefined
  }
  /** The last input into the session (ISO 8601), live or last known. */
  @lazy get lastInputAt(): string | undefined {
    return (
      lastValue(this.liveReadings?.recordReading('session.activity', this.id))?.lastInputAt ??
      undefined
    )
  }
  /** A known rich reading wins; the coarse saved reading is historical display only. */
  @lazy get contextUsagePercent(): number | undefined {
    if (this.contextUsingSaved) return this.savedContextUse?.percent
    return this.context === undefined
      ? lastValue(this.contextReading)?.contextUsagePercent
      : contextUsagePercentOf(this.context)
  }

  // Context: one atomic live value, and small presentation questions. Native
  // interpretation, capacity lookup and occupancy arithmetic stay in adapters.
  @lazy private get contextRecordState(): 'here' | 'loading' | 'gone' {
    const row = this.row
    return row === LOADING ? 'loading' : isGone(row) ? 'gone' : 'here'
  }
  @lazy private get contextReading(): Reading<SessionCondition> | undefined {
    return this.contextRecordState === 'here'
      ? this.liveReadings?.sessionConditionOf(this.id)
      : undefined
  }
  @lazy private get contextUseReading() {
    return this.contextRecordState === 'here'
      ? this.liveReadings?.recordReading('session.contextUse', this.id)
      : undefined
  }
  @lazy private get savedContextUse() {
    return lastValue(this.contextUseReading)
  }
  @lazy private get contextUsingSaved(): boolean {
    const condition = this.contextReading
    const percent =
      condition?.known && !this.contextSessionUnavailable
        ? condition.value.context?.status === 'available' ||
          condition.value.context?.status === 'stale'
          ? condition.value.context.occupancy.percent?.value
          : condition.value.contextUsagePercent
        : undefined
    return percent === undefined && this.savedContextUse !== undefined
  }
  /** The saved source's observation time, used only to label historical output. */
  @lazy get contextLastAt(): number | undefined {
    if (!this.contextUsingSaved) return undefined
    // The observation time, never when this client app received it (POD-8047).
    return lastObservedAt(this.contextUseReading)
  }
  @lazy get contextMeasuredAt(): string | undefined {
    if (this.contextUsingSaved) return this.savedContextUse?.measuredAt
    const context = this.context
    return context?.status === 'available' || context?.status === 'stale'
      ? context.sample.at
      : undefined
  }
  /** Original observation, including identity, model, accuracy and event time.
   * Requested model changes never relabel it. Offline is derived below. */
  @lazy get context(): ContextSummary | undefined {
    return lastValue(this.contextReading)?.context
  }
  /** The shared machine's context entry for the canonical bound driver, then
   * this harness. Preserve the pool's loading/gone answers, including an absent
   * session or machine; an inventory without the entry is unknown. */
  @lazy get contextImplementation(): Lookup<DriverContextWire | undefined> {
    const row = this.row
    if (row === LOADING || isGone(row)) return row
    if (!this.machineId) return undefined
    const machine = this.host.model('machine', this.machineId)
    if (machine === LOADING || isGone(machine)) return machine
    const driverId = this.driverId
    return driverContextFor(
      machine.driverCapabilities,
      driverId === undefined ? undefined : canonicalDriverIdOf(driverId),
      this.agentKind,
    )
  }
  @lazy get contextCapability(): ContextCapability | undefined {
    return here(this.contextImplementation)?.capability
  }
  @lazy get contextAvailability(): ContextAvailability | undefined {
    return here(this.contextImplementation)?.availability
  }
  /** Implementation support is distinct from native availability and the
   * current session reading. An old inventory is unknown, never unsupported. */
  @lazy get contextSupport(): 'unknown' | 'supported' | 'unsupported' {
    const context = here(this.contextImplementation)
    if (context === undefined) return 'unknown'
    return context.capability === undefined || context.availability.status === 'unsupported'
      ? 'unsupported'
      : 'supported'
  }
  @lazy get contextProvenance(): 'normalized' | 'legacy-percent' | 'saved-measurement' | undefined {
    if (this.contextUsingSaved) return 'saved-measurement'
    if (this.context !== undefined) return 'normalized'
    return lastValue(this.contextReading)?.contextUsagePercent !== undefined
      ? 'legacy-percent'
      : undefined
  }
  @lazy get contextOccupancy(): ContextOccupancy | undefined {
    if (this.contextUsingSaved) return undefined
    const context = this.context
    return context?.status === 'available' || context?.status === 'stale'
      ? context.occupancy
      : undefined
  }
  /** Untruncated adapter percentage. Legacy peers supply only a percentage,
   * with no sample identity, token counts, capacity or rich detail. */
  @lazy get contextPercent(): number | undefined {
    if (this.contextUsingSaved) return this.savedContextUse?.percent
    return this.context === undefined
      ? lastValue(this.contextReading)?.contextUsagePercent
      : this.contextOccupancy?.percent?.value
  }
  /** Unit fraction only for drawing the circle; never a reconstructed count. */
  @lazy get contextRatio(): number | undefined {
    return this.contextPercent === undefined ? undefined : Math.min(1, this.contextPercent / 100)
  }
  @lazy get contextRemainingTokens(): number | undefined {
    return this.contextOccupancy?.remainingTokens?.value
  }
  @lazy get contextCapacity(): ContextCapacity | undefined {
    if (this.contextUsingSaved) return undefined
    const context = this.context
    return context?.status === 'unsupported' ? undefined : context?.effectiveCapacity
  }
  @lazy get contextCapacityBasis(): ContextCapacity['basis'] | undefined {
    return this.contextCapacity?.basis
  }
  @lazy get contextObservedModel(): ContextModelIdentity | undefined {
    if (this.contextUsingSaved) return undefined
    const context = this.context
    return context?.status === 'unsupported' ? undefined : context?.model
  }
  @lazy private get contextCurrent(): boolean {
    return this.contextReading?.known === true && !this.contextSessionUnavailable
  }
  @lazy private get contextSessionUnavailable(): boolean {
    return (
      (this.status !== 'live' && this.status !== 'starting') ||
      (!!this.machineId && this.host.live?.onlineOf(this.machineId) === false)
    )
  }
  /** Transport loss makes a retained measurement stale. Age alone never
   * invalidates an idle online sample, so this getter needs no clock. */
  @lazy get contextState(): ContextSummary['status'] | 'unknown' {
    if (this.contextRecordState === 'loading') return 'unknown'
    if (this.contextRecordState === 'gone' || isGone(this.contextImplementation))
      return 'unavailable'
    if (this.contextUsingSaved) return 'stale'
    const context = this.context
    if (this.contextOccupancy !== undefined || this.contextProvenance === 'legacy-percent')
      return context?.status === 'stale' || !this.contextCurrent ? 'stale' : 'available'
    if (context?.status === 'unsupported') return 'unsupported'
    if (!this.contextCurrent && context !== undefined) return 'unavailable'
    if (context !== undefined) return context.status
    if (this.contextSupport === 'unsupported') return 'unsupported'
    if (this.contextSessionUnavailable) return 'unavailable'
    const availability = this.contextAvailability
    return availability?.status === 'unavailable' ? 'unavailable' : 'unknown'
  }
  @lazy({ equals: compareStructural }) get contextReason(): ContextReason | undefined {
    if (this.contextRecordState === 'gone')
      return { code: 'session-gone', message: 'This session is no longer available' }
    if (isGone(this.contextImplementation))
      return { code: 'machine-gone', message: 'This session’s machine is no longer available' }
    if (this.contextUsingSaved)
      return { code: 'last-known', message: 'Last context measurement made by the machine' }
    const context = this.context
    if (context && context.status !== 'available') return context.reason
    if (this.contextState === 'stale')
      return {
        code: 'offline',
        message: 'Last context measurement; the live session is unavailable',
      }
    if (this.contextProvenance !== undefined) return undefined
    if (this.contextRecordState === 'here' && this.contextSessionUnavailable)
      return { code: 'offline', message: 'A live context measurement is unavailable' }
    const availability = this.contextAvailability
    return availability?.status === 'available' ? undefined : availability?.reason
  }
  /** Rich reads require an attributable current sample and declared support.
   * They are never offered for the legacy percentage compatibility reading. */
  /** The bound driver compacts this harness's context on request (POD-7657),
   * as the machine's inventory says. Only a running session is offered it; an
   * older inventory never offers it. */
  @lazy get canCompact(): boolean {
    return this.status === 'live' && here(this.contextImplementation)?.compact === true
  }
  /** A turn is open: compacting now would race it, so the driver refuses. */
  @lazy get compactWaitsForTurn(): boolean {
    return turnOpen(this.agentState)
  }
  @lazy get contextDetailLevel(): ContextCapability['detail'] {
    return this.contextProvenance === 'normalized' &&
      this.contextState === 'available' &&
      this.contextSupport === 'supported'
      ? (this.contextCapability?.detail ?? 'none')
      : 'none'
  }
  /** The terminal's size: the server's stored size while nothing runs it, so a
   *  cached terminal view opens at the right size with the daemon offline. */
  @lazy({ equals: compareStructural }) get geometry(): SessionView['geometry'] {
    return lastValue(this.liveReadings?.sessionTerminalStateOf(this.id))?.geometry
  }
  /**
   * A Concertmaster's activity label for the call in flight (POD-7528), and the
   * call it names; undefined until one arrives. Read only by the murmur, so the
   * server's labeller runs only while a Concertmaster chat is on screen.
   */
  @lazy({ equals: compareStructural }) get murmurLabel():
    | { readonly callId: string; readonly label: string }
    | undefined {
    if (this.status !== 'live' && this.status !== 'starting') return undefined
    return lastValue(this.liveReadings?.sessionMurmurLabelOf(this.id)) ?? undefined
  }

  // Private live detail. Only an open pane or a hover should hold this session key.
  @lazy get agentDetail(): SessionAgentDetail | undefined {
    if ((this.status !== 'live' && this.status !== 'starting') || this.agentKind === 'shell')
      return undefined
    const reading = this.liveReadings?.recordReading('session.agentDetail', this.id)
    return reading?.known && this.machineOnline !== false ? reading.value : undefined
  }
  @lazy get agentDetailText(): string | undefined {
    const detail = this.agentDetail
    if (!detail) return undefined
    const tasks = detail.tasks
      .map((task) => task.title)
      .filter(Boolean)
      .join(' · ')
    return this.agentState?.waitingOn && tasks ? tasks : detail.line || tasks || undefined
  }

  // Stored fields
  @lazy private get residentRow(): StoredRow | typeof LOADING | undefined {
    return omitGone(this.host.row('session', this.id, 'mark')) as
      | StoredRow
      | typeof LOADING
      | undefined
  }

  /** The standing distinguishes shells from agents. Observe just the filed kind
   * so renewing a working session never prepares its display fields. */
  @lazy get agentKind(): SessionView['agentKind'] {
    return (this.host.sessionAgentKind(this.id) ||
      this.storedField('agentKind')) as SessionView['agentKind']
  }

  /** The pool holds the session's record (without asking for an absent one). */
  @lazy get known(): boolean {
    return this.residentRow !== undefined && this.residentRow !== LOADING
  }

  override storedField(property: string): unknown {
    if (this.residentRow !== LOADING)
      return (this.residentRow as Readonly<Record<string, unknown>> | undefined)?.[property]
    const row = omitGone(this.host.row('session', this.id))
    if (row === LOADING) throw LOADING
    return (row as Record<string, unknown> | undefined)?.[property]
  }

  @lazy
  get exists(): boolean {
    if (this.residentRow !== LOADING) return this.residentRow !== undefined
    const row = omitGone(this.host.row('session', this.id))
    if (row === LOADING) throw LOADING
    return row !== undefined
  }

  // Presence: open means present on the task, including a hibernated session.
  @lazy
  get archived(): boolean | undefined {
    const flag = this.host.sessionArchiveField(this.id)
    if (flag !== undefined) return flag
    const row = omitGone(this.host.row('session', this.id, 'mark'))
    if (row === undefined) return undefined
    return Boolean(this.storedField('archived'))
  }

  @lazy
  get open(): boolean {
    return !this.archived && this.exists && this.status !== 'exited'
  }

  @lazy
  get onRoster(): boolean {
    return !this.archived && this.rosterEligible
  }

  @lazy
  get rosterEligible(): boolean {
    return this.exists && this.agentKind !== 'shell'
  }

  @lazy get workingFact(): boolean {
    return countsAsWorking(this.standing)
  }

  @lazy get atWork(): boolean {
    return this.workingFact
  }

  @lazy get motion(): MotionPhase {
    return standingMotion(this.standing, this.exists && sessionTurnFinished(this))
  }

  @lazy
  get workingMotion(): boolean {
    return this.motion === 'working'
  }

  @lazy
  get settled(): boolean {
    return !this.open || this.motion === 'done'
  }

  @lazy
  get executing(): boolean {
    return worksNow(this)
  }

  @lazy
  get stateSinceMs(): number {
    return Date.parse(this.agentState?.since ?? this.activityAt)
  }

  @lazy
  get workingSinceMs(): number | null {
    return this.workingFact && Number.isFinite(this.stateSinceMs) ? this.stateSinceMs : null
  }

  // Timing and fleet: one session's contribution, shared by every owner row.
  @lazy({ equals: compareStructural })
  get fleet(): SidebarSessionFacts['fleet'] {
    return fleetOf([this as unknown as SliceSession], () => this.open)
  }

  @lazy get workingMsTotal(): number | undefined {
    return this.agentState?.workingMsTotal
  }

  /** A foreground visit can hide the dot before its read mark has been saved. */
  @lazy get needsReadMark(): boolean {
    return sessionUnread({
      readAt: this.readAt,
      readPending: this.storedField('readPending') === true,
      turnFinishedAt: this.turnFinishedAt,
    })
  }
  @lazy get unread(): boolean {
    if (this.readObservation.blocked) return true
    if (this.readObservation.viewing) return false
    const seen = this.readObservation.seenAt
    return (
      this.needsReadMark &&
      (!seen || sessionUnread({ readAt: seen, turnFinishedAt: this.turnFinishedAt }))
    )
  }

  @lazy({ equals: compareStructural })
  get workingTimer(): SidebarSessionFacts['working'] {
    if (!this.workingFact) return undefined
    return {
      stateSince: this.stateSinceMs,
      sinceMs: this.stateSinceMs,
      ...(this.workingMsTotal !== undefined ? { baseMs: this.workingMsTotal } : {}),
    }
  }

  @lazy({ equals: compareStructural })
  get waitingTimer(): NonNullable<SidebarSessionFacts['waitingOpen']> {
    return {
      stateSince: this.stateSinceMs,
      sinceMs:
        Date.parse(this.concertmasterAskedAt ?? this.offer?.createdAt ?? '') || this.stateSinceMs,
    }
  }

  @lazy get doneSinceMs(): number {
    return this.stateSinceMs || 0
  }

  // A seat on a coordinated task (POD-2171): one derivation (`coordinatedSeat`)
  // per role, which every coordinated surface reads. Uncoordinated readers keep
  // `word`, `motion` and the rest above, as they were.
  /** Open pending interactions addressed to this session: how many, and the earliest asked. */
  @lazy({ equals: compareStructural })
  get openInteractions(): SeatInteractions {
    return this.exists ? this.host.sessionOpenInteractions(this.id) : NO_INTERACTIONS
  }

  /** Its own task is open: a closed task asks nothing of its seats. */
  @lazy get taskOpen(): boolean {
    const issueId = this.exists ? this.issueId : undefined
    return !issueId || this.host.issueObject(issueId).finished !== true
  }

  @lazy({ equals: compareStructural })
  get coordinatorSeat(): CoordinatedSeat {
    return this.roleSeat('coordinator')
  }

  @lazy({ equals: compareStructural })
  get delegateSeat(): CoordinatedSeat {
    return this.roleSeat('delegate')
  }

  private roleSeat(role: SeatRole): CoordinatedSeat {
    return coordinatedSeat(this, role, this.openInteractions, this.taskOpen)
  }

  @lazy get errorClass(): string | null {
    return this.word === 'error' ? seatErrorClass(this) : null
  }

  @lazy get unstarted(): boolean {
    return unstarted(this as unknown as SliceSession)
  }

  /** The shared session answer, including a lost or not yet known link. */
  @lazy({ equals: compareStructural }) get standing(): SessionStanding {
    return sessionStanding(this, {
      issueClosed: !this.exists || !this.taskOpen,
      pendingInteractions: this.openInteractions.count,
    })
  }

  @lazy get word(): SessionWord {
    return this.standing.word
  }

  @lazy get standingLabel(): string {
    const heard = this.standing.stale ? this.machineLastSeenAt : undefined
    return standingText(this.standing, heard, heard ? now(60_000) : 0)
  }

  /** Error or Needs you: the two words that carry the colour and the dot. */
  @lazy get attention(): boolean {
    return wordWantsAttention(this.word)
  }

  /** Formal task progress counts confirmed non-shell agents. */
  @lazy
  get confirmedWorking(): boolean {
    return this.agentKind !== 'shell' && this.executing
  }

  // History: one scalar per question, shared by navigation and every mission.
  @lazy
  get moved(): boolean {
    return Boolean(this.handoffTarget)
  }

  @lazy
  get lastInput(): string | undefined {
    return this.lastInputAt
  }

  @lazy
  get transcript(): boolean | undefined {
    return this.transcriptAvailable
  }

  @lazy
  get historyKind(): SessionView['agentKind'] {
    return this.agentKind
  }

  // Display joins: these are resolved from linked rows, not stored SessionMeta fields.
  @lazy
  get machineName(): SessionView['machineName'] {
    return this.storedField('machineName') as SessionView['machineName']
  }

  @lazy
  get condition(): SessionView['condition'] {
    return this.storedField('condition') as SessionView['condition']
  }

  // Attention and ordering are session facts shared by the phone inbox and roster.
  @lazy get attentionGroup() {
    return standingGroup(this.standing)
  }

  @lazy get recency(): string {
    const deadline = Date.parse(this.snoozedUntil ?? '')
    return effectiveRecency(
      this as SessionView,
      Number.isFinite(deadline) && this.host.inputs.reached(deadline) ? deadline : -Infinity,
    )
  }

  @lazy get turnFinishedMs(): number | null {
    return parseMs(this.turnFinishedAt)
  }

  // Links
  @lazy
  get issueLink(): string | null {
    return this.host.visibleInputs.links.session.issue(this.id)
  }

  @lazy
  get worktreeLink(): string | null {
    return this.host.visibleInputs.links.session.worktree(this.id)
  }
}

export class WorktreeModel extends EntityModel {
  /**
   * The repo's name: the server-decided `repo.name` (POD-6246), else the name
   * the scan gave this lane (a repo the server has no record of yet).
   */
  @lazy get repoName(): string {
    const repoId = this.storedField('repoId')
    const name =
      typeof repoId === 'string'
        ? (here(this.host.row('repo', repoId)) as RepoRow | undefined)?.name
        : undefined
    return typeof name === 'string' && name ? name : String(this.storedField('repoName') ?? '')
  }
  @lazy get branch(): string | null | undefined {
    return this.storedField('branch') as string | null | undefined
  }
  constructor(id: string, host: ModelHost) {
    super('worktree', id, host)
  }
}

/**
 * ONE EFFECT RECORD (ADR 12 D5 E2, POD-6397): a one-off action outside the
 * database (a Stop, a merge, a file write) whose status the server moves on the
 * record. Read-only here: no client writes a status. One scalar per question.
 */
export class EffectModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('effect', id, host)
  }

  // Progress and outcome
  @lazy get status(): EffectStatus {
    return readEffectStatus(String(this.effect?.status ?? 'unknown'))
  }
  @lazy get stage(): string | undefined {
    return this.effect?.stage
  }
  @lazy({ equals: compareStructural }) get error(): EffectError | undefined {
    return this.effect?.error
  }
  /** Still on its way: waiting to start, or running. */
  @lazy get inFlight(): boolean {
    return this.status === 'pending' || this.status === 'running'
  }
  /** A start: a draft agent's `session.launch`, a named task's `issue.start`
   *  (POD-6408, POD-6410), or a session on an existing issue, `issue.begin` or
   *  `issue.addSession` (POD-6526), which the launch paint reads (POD-6411). */
  @lazy get isStart(): boolean {
    return (
      this.kind === SESSION_LAUNCH_KIND ||
      this.kind === ISSUE_START_KIND ||
      this.kind === ISSUE_BEGIN_KIND ||
      this.kind === ISSUE_ADD_SESSION_KIND
    )
  }
  /** Ended without doing its work, or without saying whether it did. A cancel
   *  is the person's own choice, not a failure. */
  @lazy get unsuccessful(): boolean {
    return this.status === 'failed' || this.status === 'expired' || this.status === 'unknown'
  }

  // A machine command's status (POD-8015)
  /** A machine command handed to a machine, whose status a person sees: not run by the server. */
  @lazy get isCommand(): boolean {
    // Its kind declares a command status. A person's ask paints at once from the queued
    // create, before the server named the machine (`machineId` arrives with its record).
    return this.machineId !== undefined || commandStatusOf(this.kind) !== undefined
  }
  /** What the command's kind declares for a person: its title, texts and cancel rule. */
  @lazy get commandView(): AnyCommandStatus | undefined {
    return this.isCommand ? commandStatusOf(this.kind) : undefined
  }
  /** The command's machine, once its record is here. */
  @lazy private get commandMachine(): ModelOf['machine'] | undefined {
    return this.machine ?? undefined
  }
  /** The command's machine name, when its record is available. */
  @lazy get commandMachineName(): string | undefined {
    return this.commandMachine?.name
  }
  /** An ended command can be put away, as on the web app. */
  @lazy get canDismiss(): boolean {
    return !this.inFlight
  }
  /** Whether the command's machine is online now; `undefined` while that is not known. */
  @lazy private get machineOnline(): boolean | undefined {
    const machine = this.commandMachine
    return machine?.onlineKnown === true ? machine.online : undefined
  }
  /**
   * What a command not yet started waits for: its machine, which is offline, or its turn in
   * the machine's queue. `undefined` once it has started or ended, or while the machine's state
   * is not known.
   */
  @lazy get waitingFor(): 'machine' | 'queue' | undefined {
    if (!this.isCommand || this.status !== 'pending') return undefined
    const online = this.machineOnline
    return online === undefined ? undefined : online ? 'queue' : 'machine'
  }
  /** A cancel was asked for and the command has not ended yet. */
  @lazy get cancelling(): boolean {
    return this.cancelRequested && this.inFlight
  }
  /**
   * Whether a person may cancel the command now, by its kind's cancel rule. Under `abandon`
   * (POD-8060) a started command may be given up while its machine is offline ("Stop waiting");
   * the server refuses it while the machine is online and decides for one it has handed over.
   */
  @lazy get canCancel(): boolean {
    const rule = this.commandView?.cancel
    if (rule === undefined || rule === 'never' || !this.inFlight || this.cancelRequested) {
      return false
    }
    if (rule === 'abandon') return this.status === 'pending' || this.machineOnline === false
    return rule === 'any-time' || this.status === 'pending'
  }
  /** The cancel's words: "Stop waiting" for a started command its machine may still finish. */
  @lazy get cancelLabel(): 'Cancel' | 'Stop waiting' {
    return this.commandView?.cancel === 'abandon' && this.status === 'running'
      ? 'Stop waiting'
      : 'Cancel'
  }
  /** The command's status in words: a title, one line, its tone, and any detail. */
  @lazy({ equals: compareStructural }) get statusText(): CommandStatusText | undefined {
    if (!this.isCommand) return undefined
    return commandStatusText(this.commandView, {
      kind: this.kind,
      status: this.status,
      stage: this.stage,
      error: this.error,
      result: this.result,
      cancelRequested: this.cancelRequested,
      deadline: this.effect?.deadline,
      machineOnline: this.machineOnline,
      machineName: this.commandMachine?.name,
    })
  }

  // A human gate (POD-6674)
  /** An agent's request for a management operation, which waits for its person. */
  @lazy get isApproval(): boolean {
    return this.kind === APPROVAL_EFFECT_KIND
  }
  /** Waiting for its person to decide: pending, and nobody has. */
  @lazy get awaitingDecision(): boolean {
    return this.decision === null && this.status === 'pending'
  }
  /** The request as the agent filed it: the operation and where it came from.
   *  `op` is checked by the screen that shows it (the catalog grows). */
  @lazy({ equals: compareStructural }) get approvalRequest(): ApprovalRequestView | undefined {
    if (!this.isApproval) return undefined
    const input = this.input as
      | Partial<Record<'op' | 'machineId' | 'sessionId' | 'issueId', unknown>>
      | null
      | undefined
    if (!input || typeof input.sessionId !== 'string' || typeof input.machineId !== 'string')
      return undefined
    return {
      op: input.op,
      machineId: input.machineId,
      sessionId: input.sessionId,
      issueId: typeof input.issueId === 'string' ? input.issueId : null,
    }
  }
}

/**
 * The machine command records among an owner's effects, newest first (POD-8015). Commands
 * awaiting an answer need ended records too; strip visibility is a separate shared rule.
 */
export function commandRecordsOf(effects: Iterable<EffectModel>): EffectModel[] {
  return [...effects]
    .filter((effect) => effect.isCommand)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

/** Issue and session strips show the newest per kind; success hides itself and older trouble. */
export function commandStripRecordsOf(effects: Iterable<EffectModel>): EffectModel[] {
  const seen = new Set<string>()
  return commandRecordsOf(effects).filter((record) => {
    if (seen.has(record.kind)) return false
    seen.add(record.kind)
    return record.status !== 'succeeded'
  })
}

/** What an approval record asks for (`ApprovalEffectInput`, read structurally). */
export interface ApprovalRequestView {
  readonly op: unknown
  readonly machineId: string
  readonly sessionId: string
  readonly issueId: string | null
}
export interface EffectModel
  extends Readonly<Omit<EffectRecordWire, 'id'>>,
    RelationGetters<'effect'> {
  /** Stamped at the row-source boundary: the record is routed to the viewer. */
  readonly forViewer?: boolean
}

class RepoModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('repo', id, host)
  }

  /** One addressed facade for every join. Its fields still track independently. */
  @lazy override get row(): Lookup<Readonly<Record<string, unknown>>> {
    return super.row
  }
}

/**
 * The issue's editable fields as setters take them (`issue.stage = 'review'`).
 * `title` reads and edits the stored title; a worklist row derives its own label.
 */
interface IssueEdits {
  get title(): string
  set title(value: string)
  get stage(): string
  set stage(value: EditableStage)
  get readAt(): string | null | undefined
  set readAt(value: string)
}

/**
 * A model with its schema getters, typed. The getters are installed from the
 * schema at runtime (`installFields`); their TYPES come from the slice types
 * the feed rows already carry, so no field list is written here.
 */
// Schema-installed session fields are typed by their wire contract. Derived
// presence fields above keep their scalar types, and no row is stored here.
export interface SessionModel
  extends Readonly<
      Omit<SessionView, 'archived' | 'condition' | 'messageDraft' | keyof SessionLiveFields>
    >,
    RelationGetters<'session'> {}

export interface IssueModel
  extends Readonly<
      Pick<
        IssueProjection,
        | 'priority'
        | 'visibility'
        | 'acceptance'
        | 'assignee'
        | 'machineId'
        | 'cloudPlace'
        | 'subtaskSandbox'
      >
    >,
    Readonly<Omit<SliceIssue, 'title' | 'stage' | 'readAt' | 'description' | 'gitState'>>,
    IssueEdits,
    RelationGetters<'issue'> {
  /** The stored projection uses the full wire contract. */
  readonly gitState?: IssueGitState | null
}

/**
 * MY PER-USER RECORDS (POD-6673): pins, tab orders, personal settings and read
 * positions, synced to every device of mine and to nobody else. One shared model
 * per record; screens read these, never a request.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: installFields installs every schema field on this prototype; the interface describes those accessors.
export class PinModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('pin', id, host)
  }
}
export interface PinModel extends Readonly<PinWire> {}

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: installFields installs every schema field on this prototype; the interface describes those accessors.
export class UserLayoutModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('userLayout', id, host)
  }
}
export interface UserLayoutModel extends Readonly<LayoutWire> {}

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: installFields installs every schema field on this prototype; the interface describes those accessors.
export class TabOrderModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('tabOrder', id, host)
  }
}
export interface TabOrderModel extends Readonly<TabOrderWire> {}

/**
 * My personal settings, resolved: every leaf I never chose reads as its default
 * (the row source resolves the record's flat leaves). The record is always
 * present for the principal, so a reader never handles "no settings".
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: installFields installs every schema field on this prototype; the interface describes those accessors.
export class UserPreferencesModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('userPreferences', id, host)
  }
  // Roles
  /** The harness a coding session starts with when a task leaves its agent on Auto. */
  @lazy get codingHarness(): string {
    return resolveRole({ roles: this.roles } as PodiumSettings, 'coding').harness
  }
  /** Which panel a new session opens on. */
  @lazy get startScreen(): 'native' | 'chat' | 'auto' {
    return this.roles.coding.startScreen
  }
  // Sidebar
  @lazy({ equals: compareShallow }) get repoOrder(): readonly string[] {
    return this.sidebar.repoOrder
  }
}
export interface UserPreferencesModel extends Readonly<Omit<PersonalPreferences, 'userId'>> {
  readonly userId: string
}

/**
 * ONE OF MY OPEN NOTICES (POD-6881, spec §13): a synced per-user record. The
 * tray and the phone's inbox read it here; a notice resolved on the server
 * leaves the pool on its own.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: installFields installs every schema field on this prototype; the interface describes those accessors.
export class InboxNoticeModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('inboxNotice', id, host)
  }
  /** Not read yet: counted on the tray. */
  @lazy get unread(): boolean {
    return this.readAt === undefined
  }
}
export interface InboxNoticeModel extends Readonly<NoticeWire> {}

/**
 * ONE ENTRY OF A CONCERTMASTER'S CURATED CONVERSATION (POD-7211): a message
 * the agent sent (`say`), one its person sent (`user`), or an ask. The curated
 * chat and the Concertmaster dock panel read it here; an ask settled anywhere
 * moves these fields on its own.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: installFields installs every schema field on this prototype; the interface describes those accessors.
export class ConcertmasterEntryModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('concertmasterEntry', id, host)
  }
  /** An ask of any standing. */
  @lazy get isAsk(): boolean {
    return this.kind === 'ask'
  }
  /** An ask that still needs its person: what the "needs you" list holds. */
  @lazy get open(): boolean {
    return this.kind === 'ask' && this.status === 'open'
  }
}
export interface ConcertmasterEntryModel extends Readonly<ConcertmasterEntryWire> {}

/** The fading state moves slowly: the shared clock at hour precision is enough (design §9.2). */
const MEMORY_CLOCK_MS = 3_600_000

/** Where a fact sits on the Memory screen's tabs (design §10). */
export type MemoryShelf = 'profile' | 'log' | 'notes' | 'faded' | 'history'

/**
 * ONE FACT OF MY PERSON MEMORY (POD-7745, person memory design §9.2): held
 * while the Memory screen or a chat receipt reads it. Its retention and fading
 * state are `@lazy` fields on the shared clock at hour precision, never
 * `Date.now()` (POD-7748).
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: installFields installs every schema field on this prototype; the interface describes those accessors.
export class MemoryFactModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('memoryFact', id, host)
  }
  /** History: a correction replaced it, and agents no longer see it. */
  @lazy get isHistory(): boolean {
    return this.replacedBy !== undefined
  }
  /** The shared memory (`user`) or one bot's own (`agent:<bot>`): the screen's scope key. */
  @lazy get scopeKey(): string {
    return this.scope === 'agent' ? `agent:${this.botId ?? ''}` : this.scope
  }

  // Fading (design §6.1)
  /** Retention now, 0..1: 1 just after a write, 1/2 one half-life later; 1 for a profile fact. */
  @lazy get retention(): number {
    return retentionAt(now(MEMORY_CLOCK_MS), this.reinforcedAtMs, this.halfLifeMs ?? null)
  }
  /** Faded: out of the prompt (a log entry is still found by recall until it is deleted). */
  @lazy get faded(): boolean {
    return this.fadesAtMs !== undefined && this.fadesAtMs <= now(MEMORY_CLOCK_MS)
  }
  /** How long until it fades, in ms (at least 0); `null` for a fact that never fades. */
  @lazy get fadesInMs(): number | null {
    if (this.fadesAtMs === undefined) return null
    return Math.max(0, this.fadesAtMs - now(MEMORY_CLOCK_MS))
  }
  /** The Memory screen's tab this fact sits on. */
  @lazy get shelf(): MemoryShelf {
    if (this.isHistory) return 'history'
    if (this.tier === 'profile') return 'profile'
    if (this.faded) return 'faded'
    return this.tier === 'note' ? 'notes' : 'log'
  }
}
export interface MemoryFactModel extends Readonly<MemoryFactWire> {}

/**
 * THE INSTANCE SETTINGS (POD-6677): one synced record for the whole instance,
 * every member's, resolved with defaults by the row source from its flat leaf
 * fields. Screens read it here, never `settings.get`; an admin's change on any
 * device arrives on its own, and an app started offline paints its saved copy.
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: installFields installs every schema field on this prototype; the interface describes those accessors.
export class InstancePreferencesModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('instancePreferences', id, host)
  }
  /** The parent branch new issue worktrees start from; '' detects the repo's default. */
  @lazy get defaultParentBranch(): string {
    return this.gitWorkflow.defaultParentBranch
  }
  /** The host lifecycle policy the header and the machine views show. */
  @lazy({ equals: compareStructural }) get lifecycle(): Pick<
    InstancePreferences,
    'hibernation' | 'worktreeGc'
  > {
    return { hibernation: this.hibernation, worktreeGc: this.worktreeGc }
  }
  /** The load ratio hibernation acts on, or null when load pressure is off. */
  @lazy get loadPerCoreThreshold(): number | null {
    return this.hibernation.enabled ? this.hibernation.loadPerCore : null
  }
  /**
   * Every feature flag resolved: the connected server's facts (its build and
   * config, from `welcome`, held by the LiveStore) joined with this record's
   * experimental toggles and stored update channel. Before the first `welcome`
   * (an app started offline) each flag follows its saved toggle.
   */
  @lazy({ equals: compareStructural }) get features(): FeatureStates {
    return resolveFeatureStates(
      this.host.live?.connection.serverFeatures ?? OFFLINE_FEATURE_FACTS,
      {
        experimental: this.experimental,
        updateChannel: this.deployment.updateChannel,
      },
    )
  }
  /** Whether one feature is on for this install. */
  featureEnabled(id: FeatureId): boolean {
    return this.features.flags.find((flag) => flag.id === id)?.enabled ?? false
  }
}
export interface InstancePreferencesModel extends Readonly<InstancePreferences> {}

const panelOrder = (a: { position: number; id: string }, b: { position: number; id: string }) =>
  a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
export class IssuePanelTodoModel extends EntityModel {
  declare readonly id: import('@podium/model').IssuePanelItemId
  constructor(id: string, host: ModelHost) {
    super('issuePanelTodo', id, host)
  }
}
export interface IssuePanelTodoModel
  extends Readonly<Omit<IssuePanelTodoWire, 'id'>>,
    RelationGetters<'issuePanelTodo'> {}
export class IssuePanelArtifactModel extends EntityModel {
  declare readonly id: import('@podium/model').IssuePanelItemId
  constructor(id: string, host: ModelHost) {
    super('issuePanelArtifact', id, host)
  }
}
export interface IssuePanelArtifactModel
  extends Readonly<Omit<IssuePanelArtifactWire, 'id'>>,
    RelationGetters<'issuePanelArtifact'> {}
export class IssuePanelDeferredModel extends EntityModel {
  declare readonly id: import('@podium/model').IssuePanelItemId
  constructor(id: string, host: ModelHost) {
    super('issuePanelDeferred', id, host)
  }
}
export interface IssuePanelDeferredModel
  extends Readonly<Omit<IssuePanelDeferredWire, 'id'>>,
    RelationGetters<'issuePanelDeferred'> {}
export class IssuePanelStateModel extends EntityModel {
  declare readonly id: import('@podium/model').IssueId
  constructor(id: string, host: ModelHost) {
    super('issuePanelState', id, host)
  }
}
export interface IssuePanelStateModel
  extends Readonly<Omit<IssuePanelStateWire, 'id'>>,
    RelationGetters<'issuePanelState'> {}
/** An issue's brief, its own synced record keyed by the issue id (POD-6921). */
export class IssueBriefModel extends EntityModel {
  declare readonly id: import('@podium/model').IssueId
  constructor(id: string, host: ModelHost) {
    super('issueBrief', id, host)
  }
}
export interface IssueBriefModel
  extends Readonly<Omit<IssueBriefWire, 'id'>>,
    RelationGetters<'issueBrief'> {}
/** An issue's description, its own synced record keyed by the issue id (POD-6921). */
export class IssueDescriptionModel extends EntityModel {
  declare readonly id: import('@podium/model').IssueId
  constructor(id: string, host: ModelHost) {
    super('issueDescription', id, host)
  }
}
export interface IssueDescriptionModel
  extends Readonly<Omit<IssueDescriptionWire, 'id'>>,
    RelationGetters<'issueDescription'> {}

export type ModelOf = {
  issueBrief: IssueBriefModel
  issueDescription: IssueDescriptionModel
  issuePanelTodo: IssuePanelTodoModel
  issuePanelArtifact: IssuePanelArtifactModel
  issuePanelDeferred: IssuePanelDeferredModel
  issuePanelState: IssuePanelStateModel

  credential: CredentialModel
  member: MemberModel
  device: DeviceModel
  instancePreferences: InstancePreferencesModel
  repository: RepositoryModel
  messageRecord: MessageModel
  pendingInteraction: PendingInteractionModel
  machine: MachineModel
  automation: AutomationModel
  automationRun: AutomationRunModel
  issue: IssueModel &
    Readonly<Omit<SliceIssue, 'title' | 'stage' | 'readAt' | 'description'>> &
    IssueEdits &
    RelationGetters<'issue'>
  session: SessionModel
  worktree: WorktreeModel &
    Readonly<Pick<SliceWorktree, 'path' | 'repoId' | 'repoPath'>> &
    RelationGetters<'worktree'>
  repo: RepoModel & Readonly<RepoRow> & { readonly path?: string } & RelationGetters<'repo'>
  effect: EffectModel
  pin: PinModel
  userLayout: UserLayoutModel
  tabOrder: TabOrderModel
  userPreferences: UserPreferencesModel

  inboxNotice: InboxNoticeModel
  concertmasterEntry: ConcertmasterEntryModel
  memoryFact: MemoryFactModel
  agentProfile: AgentProfileModel
  workflow: WorkflowModel
  workflowRevision: WorkflowRevisionModel
  workflowBinding: WorkflowBindingModel
  workflowRun: WorkflowRunModel
  subscription: SubscriptionModel
}

/** The installed class registry. Deferred kinds join it before their first model
 * is constructed; generic tables can already ingest all schema entities. */
export type ModelClass = (new (
  id: string,
  host: ModelHost,
) => EntityModel) &
  Pick<typeof EntityModel, 'answers'>
export const MODEL_CLASSES: Readonly<Partial<Record<EntityName, ModelClass>>> = {
  issue: IssueModel,
  session: SessionModel,
  worktree: WorktreeModel,
  repo: RepoModel,
  effect: EffectModel,
  issueBrief: IssueBriefModel,
  issueDescription: IssueDescriptionModel,
  issuePanelTodo: IssuePanelTodoModel,
  issuePanelArtifact: IssuePanelArtifactModel,
  issuePanelDeferred: IssuePanelDeferredModel,
  issuePanelState: IssuePanelStateModel,
  pin: PinModel,
  userLayout: UserLayoutModel,
  tabOrder: TabOrderModel,
  userPreferences: UserPreferencesModel,

  inboxNotice: InboxNoticeModel,
  concertmasterEntry: ConcertmasterEntryModel,
  memoryFact: MemoryFactModel,
  instancePreferences: InstancePreferencesModel,
}

for (const [entity, Model] of Object.entries(MODEL_CLASSES) as [EntityName, ModelClass][]) {
  installFields(Model.prototype, entity, Model.answers)
  installRelations(Model.prototype, entity)
}

// Registration contains class metadata only, never rows or per-record objects.
const deferredClasses = observable.map<EntityName, ModelClass | Error>(undefined, { deep: false })
let deferredRequest: Promise<unknown> | undefined
export function loadSyncedModels(): Promise<unknown> {
  deferredRequest ??= Promise.all([
    import('./synced-models'),
    import('./message-models'),
    import('./requested-models'),
    import('./workflow-models'),
  ]).catch((cause) => {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    runInAction(() => {
      for (const entity of Object.keys(SCHEMA) as EntityName[])
        if (!MODEL_CLASSES[entity]) deferredClasses.set(entity, error)
    })
  })
  return deferredRequest
}

/** A deferred model read subscribes to its kind until the import settles. No
 * record ingestion happens here: it already happened on the source receipt. */
export function modelClass(entity: EntityName): ModelClass | typeof LOADING {
  const Model = MODEL_CLASSES[entity] ?? deferredClasses.get(entity)
  if (Model instanceof Error) throw Model
  if (Model) return Model
  void loadSyncedModels()
  return LOADING
}

/** Install complete schema fields using the same generic installer as the
 * startup kinds, then wake pending model readers together. */
export function registerModels(
  schema: Partial<ModelSchema>,
  models: Partial<Record<EntityName, ModelClass>>,
): void {
  Object.assign(SCHEMA, schema)
  const entries = Object.entries(models) as [EntityName, ModelClass][]
  for (const [entity, Model] of entries) {
    installFields(Model.prototype, entity, Model.answers)
    installRelations(Model.prototype, entity)
  }
  Object.assign(MODEL_CLASSES, models)
  runInAction(() => {
    for (const [entity, Model] of entries) deferredClasses.set(entity, Model)
  })
}
