/**
 * A second process that opens the daemon database READ-ONLY while the daemon holds it
 * (POD-7685): the shape of POD-7691's reader. Prints one JSON line with what it read.
 */
import { openDatabase } from '@podium/runtime/sqlite'

const path = process.argv[2]
if (!path) throw new Error('database path is required')

const db = openDatabase(path, { readOnly: true })
try {
  const id = db.prepare("SELECT value FROM daemon_meta WHERE key = 'database_id'").get() as
    | { value: string }
    | undefined
  const pending = db.prepare("SELECT value FROM daemon_meta WHERE key = 'reader_probe'").get() as
    | { value: string }
    | undefined
  let writeRefused = false
  try {
    db.exec("INSERT INTO daemon_meta (key, value, updated_at) VALUES ('from_reader', 'x', 0)")
  } catch {
    writeRefused = true
  }
  process.stdout.write(
    `${JSON.stringify({ databaseId: id?.value, readerProbe: pending?.value, writeRefused })}\n`,
  )
} finally {
  db.close()
}
