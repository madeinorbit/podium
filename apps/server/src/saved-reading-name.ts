/** The name a `saved-reading` signal carries for one record's value of one topic. */
export function savedReadingName(topic: string, recordId: string): string {
  return `${topic} ${recordId}`
}

/** A {@link savedReadingName} read back; undefined for anything else. */
export function parseSavedReadingName(
  name: string,
): { topic: string; recordId: string } | undefined {
  const at = name.indexOf(' ')
  if (at <= 0 || at === name.length - 1) return undefined
  return { topic: name.slice(0, at), recordId: name.slice(at + 1) }
}
