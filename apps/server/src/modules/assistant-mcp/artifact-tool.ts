/**
 * `read_artifact` (POD-9318): the files attached to a task. The list is the task's own panel; a
 * file's bytes come from Podium's stored copy through `issues.artifactRead`, the command the CLI
 * uses, so it answers with the machine off. Text is shown in pages, a picture as MCP image
 * content; anything else, and anything too large, is a link the person opens in Podium.
 */

import type { IssuePanelArtifact } from '@podium/model'
import { formatPodiumLink } from '@podium/protocol'
import { artifactContentType } from '../issues/artifact-store'
import type { IssueArtifactContent } from '../issues/service/crud'
import {
  agentTextSchema,
  NULLABLE_COUNT,
  NULLABLE_TEXT,
  OFFSET_ARGUMENT,
  pageOf,
  READ_ONLY,
  readTaskResults,
  resultWithAgentText,
  shownText,
  TASK_ARGUMENT,
} from './results'
import { issueUrl, literal, quoted, type TaskReport, ToolRefusal, textResult } from './task-tools'
import type { AssistantTool, AssistantToolContext } from './tools'

/** The largest picture sent inline; as base64 it is 4 MiB. */
export const IMAGE_MAX_BYTES = 3 * 1024 * 1024
/** The largest file read to show its text. */
export const TEXT_FILE_MAX_BYTES = 2 * 1024 * 1024

type Shown = 'text' | 'image' | 'link'

/** The media type a file's name says, without its parameters. */
const typeOf = (path: string): string => artifactContentType(path).split(';')[0]?.trim() ?? ''

/** The picture format the bytes really have: a client may fail on a wrongly named one. */
export function imageTypeOf(bytes: Uint8Array): string | undefined {
  const head = Buffer.from(bytes.subarray(0, 12)).toString('latin1')
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif'
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp'
  return undefined
}

/** The bytes as text, or undefined when they are none. */
function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

const INLINE_IMAGE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function linkTo(
  ctx: AssistantToolContext,
  ref: string,
  artifact: IssuePanelArtifact,
  file?: string,
): string {
  return artifact.artifactId
    ? formatPodiumLink(ctx.origin, {
        kind: 'artifact',
        issue: ref,
        artifactId: artifact.artifactId,
        entry: file ?? artifact.entry ?? null,
      })
    : issueUrl(ctx, ref)
}

/** A name is the last part of what may be a path on a machine. */
const nameOf = (artifact: IssuePanelArtifact): string =>
  artifact.path.split(/[/\\]/).filter(Boolean).pop() ?? artifact.path

function listing(ctx: AssistantToolContext, report: TaskReport, show: (text: string) => string) {
  return (report.panel?.artifacts ?? []).map((artifact) => ({
    id: artifact.artifactId ?? null,
    url: linkTo(ctx, report.displayRef, artifact),
    addedAt: artifact.addedAt,
    agentText: {
      name: nameOf(artifact),
      ...(artifact.title ? { title: show(artifact.title) } : {}),
      files: (artifact.files ?? []).map((file) => ({
        path: file.path,
        size: file.size,
        type: typeOf(file.path),
      })),
    },
  }))
}

export const READ_ARTIFACT_TOOL: AssistantTool = {
  name: 'read_artifact',
  title: 'Show a task’s attached files',
  description:
    'The files attached to a task: screenshots, reports, plans and other results an agent put there for the person, and files the person attached. Use it for "show me the screenshot" or "what does the report say?". Call it with only the task to list them, then with an artifact id to see one: text comes as text, a picture as a picture, anything else as a link the person can open. Code changes are not here; use get_changes.',
  inputSchema: {
    type: 'object',
    properties: {
      task: TASK_ARGUMENT,
      artifact: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'The id of one attachment from the list. Left out: the list.',
      },
      file: {
        type: 'string',
        minLength: 1,
        maxLength: 4096,
        description: 'One file of an attachment that holds several. Left out: its main file.',
      },
      offset: OFFSET_ARGUMENT,
    },
    required: ['task'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string' },
      url: { type: 'string', description: 'The task, or the file shown, in Podium.' },
      artifacts: {
        type: 'array',
        description: 'The attachments, when no artifact was named.',
        items: {
          type: 'object',
          properties: {
            id: { ...NULLABLE_TEXT, description: 'Pass as "artifact"; null: only the link works.' },
            url: { type: 'string' },
            addedAt: { type: 'string' },
            agentText: agentTextSchema('Its name, title and files with their sizes in bytes.'),
          },
          required: ['id', 'url', 'addedAt', 'agentText'],
        },
      },
      artifact: {
        type: 'object',
        description: 'The one file asked for.',
        properties: {
          id: { type: 'string' },
          shown: {
            type: 'string',
            enum: ['text', 'image', 'link'],
            description:
              'text: in agentText. image: in this answer’s image content. link: give the person the url.',
          },
          type: { type: 'string', description: 'The media type.' },
          size: { ...NULLABLE_COUNT, description: 'Bytes.' },
          nextOffset: {
            ...NULLABLE_COUNT,
            description: 'Pass as "offset" for more; null: the end.',
          },
          agentText: agentTextSchema('The file’s name and, for text, its text.'),
        },
        required: ['id', 'shown', 'type', 'size', 'nextOffset', 'agentText'],
      },
    },
    required: ['task', 'url'],
  },
  annotations: { title: 'Show a task’s attached files', ...READ_ONLY },
  async run(args, ctx) {
    const report = await readTaskResults(ctx, String(args.task ?? ''))
    const ref = report.displayRef
    const show = await shownText(ctx)
    const wanted = typeof args.artifact === 'string' ? args.artifact : undefined
    if (wanted === undefined) {
      const artifacts = listing(ctx, report, show)
      const words = [
        artifacts.length === 0
          ? `Nothing is attached to ${ref}.`
          : `${artifacts.length} attached to ${ref} (names are agent text):`,
        ...artifacts.map(
          (each) =>
            `${each.id ?? '(link only)'} ${quoted(each.agentText.title ?? each.agentText.name, 80)}: ${each.url}`,
        ),
      ]
      return textResult(words.join('\n'), { task: ref, url: issueUrl(ctx, ref), artifacts })
    }

    const all = report.panel?.artifacts ?? []
    const at = all.findIndex((each) => each.artifactId === wanted)
    const artifact = all[at]
    if (!artifact)
      throw new ToolRefusal(
        `${ref} has no attachment ${literal(wanted)}; call read_artifact with only the task to list them`,
      )
    const file = typeof args.file === 'string' ? args.file : undefined
    const entry = file ?? artifact.entry ?? artifact.files?.[0]?.path ?? nameOf(artifact)
    const known = artifact.files?.find((each) => each.path === entry)
    if (file !== undefined && artifact.files && !known)
      throw new ToolRefusal(
        `this attachment holds no file ${literal(file)}; the list names its files`,
      )
    const url = linkTo(ctx, ref, artifact, entry)
    const type = typeOf(entry)
    const answer = (
      shown: Shown,
      size: number | null,
      more: { text?: string; next?: number | null },
    ) => ({
      task: ref,
      url,
      artifact: {
        id: wanted,
        shown,
        type,
        size,
        nextOffset: more.next ?? null,
        agentText: { name: entry, ...(more.text === undefined ? {} : { text: more.text }) },
      },
    })
    const linkOnly = (size: number | null) =>
      textResult(
        `This file is too large or of a kind that is not shown here (${type}). The person can open it: ${url}`,
        answer('link', size, {}),
      )
    const cap = INLINE_IMAGE.has(type) ? IMAGE_MAX_BYTES : TEXT_FILE_MAX_BYTES
    // The size is in the list, so a file that would not be shown is not read.
    if (known && known.size > cap) return linkOnly(known.size)
    const content = (await ctx.issueCommand('artifactRead', {
      id: report.id,
      index: at + 1,
      ...(file === undefined ? {} : { file }),
    })) as IssueArtifactContent
    // Somebody changed the list between the two reads.
    if (content.artifactId !== wanted)
      throw new ToolRefusal('the attachments just changed; ask for the list again')
    const bytes = Buffer.from(content.dataBase64, 'base64')
    if (bytes.length > cap) return linkOnly(bytes.length)
    const picture = imageTypeOf(bytes)
    if (picture) {
      const structured = answer('image', bytes.length, {})
      const result = textResult(`${quoted(entry, 80)} (agent text) from ${ref}: ${url}`, structured)
      return {
        ...result,
        content: [
          ...(result.content ?? []),
          { type: 'image', data: content.dataBase64, mimeType: picture },
        ],
      }
    }
    const text = textOf(bytes)
    if (text === undefined) return linkOnly(bytes.length)
    const page = pageOf(show(text), typeof args.offset === 'number' ? args.offset : 0)
    const structured = answer('text', bytes.length, { text: page.text, next: page.nextOffset })
    return resultWithAgentText(
      `A text file attached to ${ref}${page.nextOffset === null ? '' : `; more: offset=${page.nextOffset}`}. ${url}`,
      structured.artifact.agentText,
      structured,
    )
  },
}
