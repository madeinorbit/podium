/**
 * THE LINE LAYOUT A PROGRAM MAY REWRITE (POD-9033). Claude drops the blank
 * lines between paragraphs of a paste that carried an image path (live: a
 * 440-character body recorded with blank lines 3, 5 and 8 gone), and screen
 * or paste handling can leave or eat a space at a line end. Compared with
 * blank lines and each line's trailing spaces removed, on both sides: every
 * word, and every line break between words, still has to be the same.
 */
export function promptLayout(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, ''))
    .filter((line) => line.length > 0)
    .join('\n')
}
