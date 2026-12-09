/** Shared by the machine command and machine query declarations; no schemas, so the browser
 * graph can take it without the daemon-plane frames. */

/** The UTF-8 byte length of a value's JSON text; `0` for `undefined`. */
export function jsonByteLength(value: unknown): number {
  if (value === undefined) return 0
  const text = JSON.stringify(value) ?? ''
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      // A surrogate pair is one code point of four bytes.
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}
