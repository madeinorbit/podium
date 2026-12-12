import { describe, expect, it } from 'vitest'
import { projectSecurityEvent } from './admin-routes'
import type { SecurityEventRow } from './store/settings-audit'

const names = {
  members: new Map([
    ['mike', 'Mike Wirth'],
    ['ana', 'Ana Ruiz'],
  ]),
  machines: new Map([['machine-1', 'build-box']]),
}
const row = (command: string, detail: unknown): SecurityEventRow => ({
  id: 1,
  command,
  outcome: 'applied',
  actorKind: 'user',
  actorId: 'mike',
  onBehalfOf: 'mike',
  detail,
  redactedPaths: [],
  createdAt: '2026-11-10T12:00:00Z',
})

describe('audit facts used in sentences', () => {
  it.each([
    'machines.share',
    'machines.unshare',
  ])('projects the grantee and permission for %s', (command) => {
    const projected = projectSecurityEvent(
      row(command, {
        machineId: 'machine-1',
        grantee: 'ana',
        verb: 'use',
        value: 'private-key',
        email: 'private@example.com',
        text: 'private text',
      }),
      names,
    )
    expect(projected.target).toEqual({ kind: 'machine', id: 'machine-1', name: 'build-box' })
    expect(projected.facts).toEqual({ grantee: 'Ana Ruiz', verb: 'use' })
    expect(JSON.stringify(projected)).not.toContain('private')
  })

  it('keeps both the member and the machine when removal released custody', () => {
    const projected = projectSecurityEvent(
      row('members.remove', {
        memberId: 'ana',
        machineId: 'machine-1',
        previousOwnerUserId: 'ana',
        newOwnerUserId: null,
      }),
      names,
    )
    expect(projected.target).toEqual({ kind: 'machine', id: 'machine-1', name: 'build-box' })
    expect(projected.facts).toEqual({
      member: 'Ana Ruiz',
      previousOwner: 'Ana Ruiz',
      newOwner: 'Nobody',
    })
    const plain = projectSecurityEvent(row('members.remove', { memberId: 'ana' }), names)
    expect(plain.target?.kind).toBe('member')
    expect(plain.facts).toEqual({})
  })

  it('does not project an arbitrary permission or grantee as free text', () => {
    expect(
      projectSecurityEvent(
        row('machines.share', {
          grantee: 'private@example.com',
          verb: 'private-text',
        }),
        names,
      ).facts,
    ).toEqual({ grantee: 'Removed member' })
    expect(
      projectSecurityEvent(
        row('members.disable', {
          grantee: 'ana',
          verb: 'use',
        }),
        names,
      ).facts,
    ).toEqual({})
  })
})

describe('hosted events (POD-8457)', () => {
  it('names the platform as the actor of its own changes, with no human', () => {
    const projected = projectSecurityEvent(
      {
        ...row('members.remove', { memberId: 'ana' }),
        actorKind: 'platform',
        actorId: 'organisation',
        onBehalfOf: null,
      },
      names,
    )
    expect(projected.actor).toEqual({
      kind: 'platform',
      id: 'organisation',
      name: 'The organisation (Podium Cloud)',
    })
    expect(projected.onBehalfOf).toBeNull()
    expect(projected.target).toEqual({ kind: 'member', id: 'ana', name: 'Ana Ruiz' })
  })

  it('names the credential a session started on, the session and the machine', () => {
    const projected = projectSecurityEvent(
      row('credentials.use', {
        credentialId: 'cred_1',
        sessionId: 'session-1',
        machineId: 'machine-1',
        secret: 'private-secret',
      }),
      names,
    )
    expect(projected.target).toEqual({ kind: 'credential', id: 'cred_1', name: 'A credential' })
    expect(projected.facts).toEqual({ session: 'session-1', machine: 'build-box' })
    expect(JSON.stringify(projected)).not.toContain('private')
  })

  it('reads support access as opened or closed by Podium support, never its reason', () => {
    const projected = projectSecurityEvent(
      {
        ...row('support.access', {
          action: 'opened',
          reason: 'private reason',
          expiresAt: '2026-11-11T12:00:00Z',
        }),
        actorKind: 'platform',
        actorId: 'operator:op-1',
        onBehalfOf: null,
      },
      names,
    )
    expect(projected.actor).toEqual({
      kind: 'platform',
      id: 'operator:op-1',
      name: 'Podium support',
    })
    expect(projected.facts).toEqual({ action: 'opened', until: '2026-11-11T12:00:00Z' })
    expect(JSON.stringify(projected)).not.toContain('private')
  })
})
