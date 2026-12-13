import { lazy } from '@podium/mobx-helpers'
import type { CredentialView, GitRepositoryWire, MemberView } from '@podium/model'
import { machinePathBasename, repoNameFromOrigin } from '@podium/model/browser'
import type { DeviceSignInView } from '@podium/protocol'
import { EntityModel, type ModelHost, registerModels } from './models'
import type { EntitySpec, FieldSpec, ModelSchemaName, RowArrival } from './shared/schema'

/**
 * A CREDENTIAL I own or was given (credential management §4), as
 * `credentials.list` returns it. Never a secret: the record has no field for one.
 */
export class CredentialModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('credential', id, host)
  }
  /** The viewer may rename, renew, remove and share it. */
  @lazy get canManage(): boolean {
    return this.access === 'owner' || this.access === 'manage'
  }
}
// `id` is the model's own (a plain string); the record's branded id is the same value.
export interface CredentialModel extends Readonly<Omit<CredentialView, 'id'>> {}
export class MemberModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('member', id, host)
  }

  @lazy get membershipStatus(): NonNullable<MemberView['status']> {
    return this.status ?? (this.disabledAt ? 'disabled' : 'active')
  }

  @lazy get statusLabel(): string {
    return {
      active: 'Active',
      invited: 'Invited',
      disabled: 'Disabled',
      removed: 'Removed',
    }[this.membershipStatus]
  }
}
export interface MemberModel extends Readonly<MemberView> {}
export class DeviceModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('device', id, host)
  }
}
export interface DeviceModel extends Readonly<DeviceSignInView> {}
/** One registered repository on one machine, with its worktrees: derived from
 *  the `checkout` records (POD-6644), read through the pool's model identity. */
export class RepositoryModel extends EntityModel {
  constructor(id: string, host: ModelHost) {
    super('repository', id, host)
  }
  @lazy get name(): string {
    return repoNameFromOrigin(this.originUrl) ?? (machinePathBasename(this.path) || this.path)
  }
}
export interface RepositoryModel extends Readonly<GitRepositoryWire> {}

function record(
  schema: ModelSchemaName,
  arrivesOn: RowArrival,
  key: string,
  fields: Readonly<Record<string, FieldSpec['type']>>,
  optional: readonly string[] = [],
  nullable: readonly string[] = [],
): EntitySpec {
  return {
    key,
    components: {},
    relations: {},
    why: 'One shared identity for a public requested record.',
    fields: Object.fromEntries(
      Object.entries(fields).map(([property, type]) => [
        property,
        {
          type,
          ...(optional.includes(property) ? { optional: true } : {}),
          ...(nullable.includes(property) ? { nullable: true } : {}),
          source: { schema, arrivesOn },
        },
      ]),
    ),
  }
}
registerModels(
  {
    credential: record(
      'CredentialView',
      'request:credentials.list',
      'id',
      {
        id: 'id',
        ownerUserId: 'id',
        label: 'string',
        type: 'string',
        identity: 'object',
        status: 'enum',
        statusReason: 'string',
        limitReachedUntil: 'isoDate',
        expiresAt: 'isoDate',
        verifiedAt: 'isoDate',
        homes: 'object',
        allowedMachines: 'object',
        sessionCount: 'number',
        access: 'enum',
        sharedWith: 'object',
        nativeLogin: 'object',
      },
      ['statusReason', 'limitReachedUntil', 'expiresAt', 'verifiedAt', 'sharedWith', 'nativeLogin'],
    ),
    member: record(
      'MemberView',
      'request:members.list',
      'id',
      {
        id: 'id',
        displayName: 'string',
        email: 'string',
        role: 'string',
        status: 'enum',
        accountId: 'id',
        avatar: 'string',
        createdAt: 'isoDate',
        disabledAt: 'isoDate',
      },
      ['email', 'status', 'accountId', 'avatar', 'createdAt', 'disabledAt'],
      ['email', 'accountId', 'avatar', 'disabledAt'],
    ),
    device: record(
      'DeviceSignInView',
      'request:auth.mobileSessions',
      'id',
      {
        id: 'id',
        kind: 'enum',
        deviceName: 'string',
        platform: 'enum',
        createdAt: 'isoDate',
        expiresAt: 'isoDate',
        lastSeenAt: 'isoDate',
        current: 'boolean',
      },
      [],
      ['lastSeenAt'],
    ),
    repository: (() => {
      // A registered root and its worktrees, derived from the `checkout`
      // records (POD-6644, `shared/checkout-repositories.ts`).
      const scan = record(
        'GitRepositoryWire',
        'replica:checkouts',
        'id',
        {
          path: 'string',
          kind: 'enum',
          branch: 'string',
          originUrl: 'string',
          repoId: 'id',
          machineId: 'id',
          worktrees: 'object',
        },
        ['branch', 'originUrl', 'repoId', 'machineId'],
      )
      // Per-machine scans use the source's identity, independent of their path.
      return {
        ...scan,
        fields: {
          ...scan.fields,
          id: {
            type: 'id',
            source: { schema: 'RequestRecordKey', arrivesOn: 'replica:checkouts' },
          },
        },
      }
    })(),
  },
  {
    credential: CredentialModel,
    member: MemberModel,
    device: DeviceModel,
    repository: RepositoryModel,
  },
)
