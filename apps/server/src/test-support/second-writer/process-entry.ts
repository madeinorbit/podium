/**
 * THE SECOND WRITER AS A SECOND PROCESS (POD-7704): a Bun child of the test, on the same SQLite
 * file as the server's store. Its options come in `PODIUM_SECOND_WRITER` (JSON); its commands
 * and replies travel over the IPC channel. See `host.ts`.
 */

import { addSink, createConsoleSink } from '@podium/logger'
import { asWorkspaceId } from '@podium/model'
import {
  memoryNow,
  type SecondWriterCommand,
  SecondWriterHost,
  type SecondWriterOptions,
  type SecondWriterReply,
} from './host'

if (!process.send) throw new Error('the second writer process needs an IPC parent')
process.once('disconnect', () => process.exit(1))
addSink(createConsoleSink({ minLevel: 'warn' }))

const raw = JSON.parse(process.env.PODIUM_SECOND_WRITER ?? '{}') as SecondWriterOptions
const send = (reply: SecondWriterReply) => process.send?.(reply)
const host = await SecondWriterHost.open(
  { ...raw, workspaceId: asWorkspaceId(raw.workspaceId) },
  send,
)
// Bun starts `performance.now()` at the process's start: this is the whole start-up.
send({ type: 'ready', startupMs: performance.now(), memory: memoryNow() })

process.on('message', (command: SecondWriterCommand) => {
  void host.handle(command).then(
    (value) => {
      send({ type: 'done', id: command.id, value })
      if (command.type === 'close') process.exit(0)
    },
    (error: unknown) =>
      send({
        type: 'done',
        id: command.id,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      }),
  )
})
