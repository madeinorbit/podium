/** Existing targets for the surface requests, all created before the reference database copy. */
import type { ApiAloneAnswer } from '../api-alone'
import type { ApiAloneFixtures } from '../api-alone-inputs'
import type { StoredSurfaceRecords } from './seed-records'

type SurfaceFixtures = NonNullable<ApiAloneFixtures['surface']>
type Advance = keyof SurfaceFixtures['workflowRuns']
type MemoryTarget = keyof SurfaceFixtures['memoryFactIds']

export async function seedSurfaceFixtures(options: {
  issueId: string
  machineId: string
  targetMachineId: string
  askingSessionId: string
  send(name: string, input: unknown, type?: 'mutation' | 'query'): Promise<ApiAloneAnswer>
  workflowRun(name: Advance, revisionId: string): Promise<{ id: string }>
  replyMessage(): Promise<string>
  memoryFact(name: MemoryTarget): Promise<{ id: string; receiptEntryId: string | null }>
  records(): Promise<StoredSurfaceRecords>
  continueAgent(): Promise<string>
}): Promise<SurfaceFixtures> {
  const call = async <T>(name: string, input: unknown, type: 'mutation' | 'query' = 'mutation') => {
    const answer = await options.send(name, input, type)
    const body = answer.body as { result?: { data?: T }; error?: unknown }
    if (answer.status !== 200 || !body.result || body.error)
      throw new Error(`surface seed ${name}: ${JSON.stringify(answer)}`)
    return body.result.data as T
  }
  // Claude setup tokens are shape-checked locally; this synthetic value contacts no provider.
  const credential = await call<{ credentialId: string }>('credentials.add', {
    type: 'anthropic.claude-token',
    label: 'surface fixture token',
    secret: 'sk-ant-oat01-surface_fixture_not_a_real_secret_01',
  })
  const workflow = await call<{ workflow: { id: string }; revision: { id: string } }>(
    'workflows.create',
    {
      scope: 'global',
      name: 'surface fixture workflow',
      instructions: 'A workflow used only by the API process proof.',
      steps: [{ id: 'one', title: 'The fixture step' }],
    },
  )
  const workflowRuns = {} as Record<Advance, string>
  for (const name of ['adopt', 'assignStep', 'checkpoint', 'retry', 'skip'] as const) {
    const run = await options.workflowRun(name, workflow.revision.id)
    workflowRuns[name] = run.id
  }
  await call('issues.addComment', { id: options.issueId, body: 'surface comment to edit' })
  await call('issues.addComment', { id: options.issueId, body: 'surface comment to delete' })
  await call('issues.addComment', { id: options.issueId, body: 'surface sync comment to delete' })
  // addComment returns the issue projection; get the comment identities from their read.
  const comments = await call<{ id: string; body: string }[]>(
    'issues.comments',
    { id: options.issueId },
    'query',
  )
  const editComment = comments.find((comment) => comment.body === 'surface comment to edit')
  const deleteComment = comments.find((comment) => comment.body === 'surface comment to delete')
  const syncDeleteComment = comments.find(
    (comment) => comment.body === 'surface sync comment to delete',
  )
  if (!editComment || !deleteComment || !syncDeleteComment)
    throw new Error('the surface comments are missing')
  const mail = await call<{ id: string }>('issues.mailSend', {
    id: options.issueId,
    body: 'surface issue mail to claim',
  })
  await call('issues.update', {
    id: options.issueId,
    patch: { description: 'First surface description' },
  })
  await call('issues.update', {
    id: options.issueId,
    patch: { description: 'Second surface description' },
  })
  const revisions = await call<{ id: number }[]>(
    'issues.textRevisions',
    { id: options.issueId, field: 'description' },
    'query',
  )
  if (!revisions[0]) throw new Error('the surface issue has no text revision')
  const uploadId = '81690000-0000-4000-8000-000000000003'
  const bytes = Buffer.from('API process proof artifact\n')
  for (const upload of [
    {
      action: 'begin',
      uploadId,
      path: 'report.md',
      entry: 'report.md',
      files: [{ path: 'report.md', size: bytes.length }],
    },
    {
      action: 'chunk',
      uploadId,
      file: 'report.md',
      offset: 0,
      dataBase64: bytes.toString('base64'),
    },
  ]) {
    await call('issues.panelApply', { id: options.issueId, op: 'artifact-upload', upload })
  }
  const published = await call<{ panel?: { artifacts?: { artifactId?: string }[] } }>(
    'issues.panelApply',
    { id: options.issueId, op: 'artifact-upload', upload: { action: 'commit', uploadId } },
  )
  const artifactId = published.panel?.artifacts?.[0]?.artifactId
  if (!artifactId) throw new Error('the surface artifact was not published')
  // clearNeedsHuman has its own target; answering must retain an actual recorded asker.
  const question = await call<{ id: string }>('issues.create', {
    repoPath: '/srv/repo',
    machineId: options.machineId,
    title: 'Surface question target',
    startNow: false,
  })
  await call('issues.setNeedsHuman', {
    id: question.id,
    question: 'Which fixture answer?',
    options: ['Continue'],
    askedBy: options.askingSessionId,
  })
  const destructiveIssueIds = {} as {
    -readonly [Name in keyof SurfaceFixtures['destructiveIssueIds']]: string
  }
  for (const command of [
    'archive',
    'close',
    'delete',
    'attach',
    'duplicate',
    'promote',
    'supersede',
  ] as const) {
    const target = await call<{ id: string }>('issues.create', {
      repoPath: '/srv/repo',
      machineId: options.machineId,
      title: `Surface sync ${command} target`,
      startNow: false,
    })
    destructiveIssueIds[command] = target.id
    if (command === 'promote')
      await call('issues.update', { id: target.id, patch: { stage: 'proposed' } })
  }
  const moveIssueIds = {} as { target: string; anchor: string }
  for (const role of ['target', 'anchor'] as const) {
    const target = await call<{ id: string }>('issues.create', {
      repoPath: '/srv/repo',
      machineId: options.machineId,
      title: `Surface move ${role}`,
      startNow: false,
    })
    moveIssueIds[role] = target.id
  }
  const subscription = await call<{ id: string }>('issues.subscriptionAdd', {
    event: 'issue.updated',
    source: { kind: 'issue', ref: options.issueId },
    subscriber: { kind: 'session', id: options.askingSessionId },
    deliver: { notify: true },
  })
  // Each destructive memory command owns a fact, copied with the reference database.
  // Undo also needs the actual receipt in the Concertmaster's chat.
  const memoryFactIds = {} as Record<MemoryTarget, string>
  let memoryUndoEntryId: string | null = null
  for (const name of ['correct', 'edit', 'forget', 'pin', 'remove', 'undo'] as const) {
    const fact = await options.memoryFact(name)
    memoryFactIds[name] = fact.id
    if (name === 'undo') memoryUndoEntryId = fact.receiptEntryId
  }
  if (!memoryUndoEntryId) throw new Error('the surface memory undo has no chat receipt')
  return {
    credentialId: credential.credentialId,
    workflowId: workflow.workflow.id,
    workflowRevisionId: workflow.revision.id,
    workflowRuns,
    editCommentId: editComment.id,
    deleteCommentId: deleteComment.id,
    syncDeleteCommentId: syncDeleteComment.id,
    issueMailId: mail.id,
    replyMessageId: await options.replyMessage(),
    syncReplyMessageId: await options.replyMessage(),
    textRevisionId: revisions[0].id,
    artifactId,
    questionIssueId: question.id,
    destructiveIssueIds,
    moveIssueIds,
    subscriptionId: subscription.id,
    memoryFactIds,
    memoryUndoEntryId,
    records: await options.records(),
    cancelMessageId: await options.replyMessage(),
    continueAgentId: await options.continueAgent(),
    targetMachineId: options.targetMachineId,
  }
}
