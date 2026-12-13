/**
 * THE LOG RECORDS A CORE TEST PROCESS WROTE (POD-8104): kept from its start when
 * `PODIUM_CORE_TEST_LOG_RECORDS` is `1`, for the `logRecords` op, so a test can ask whose
 * workspace each one names.
 */
import { addSink, type LogRecord } from '@podium/logger'
import type { CoreLogRecord } from './core-test-on-demand'

const KEPT = 20_000
const records: LogRecord[] = []

/** Keep every record from now on. Call once, before the server starts. */
export function keepCoreLogRecords(): void {
  addSink({
    name: 'core-test-records',
    write: (record) => {
      records.push(record)
      if (records.length > KEPT) records.splice(0, records.length - KEPT)
    },
  })
}

/** The kept records whose message is one of `msgs`, as plain data. */
export function coreLogRecords(msgs: readonly string[]): CoreLogRecord[] {
  const wanted = new Set(msgs)
  return records
    .filter((record) => wanted.has(record.msg))
    .map(
      (record) =>
        Object.fromEntries(
          Object.entries(record).map(([key, value]) => [
            key,
            key === 'err' ? JSON.stringify(value) : value,
          ]),
        ) as CoreLogRecord,
    )
}
