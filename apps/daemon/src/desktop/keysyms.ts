/**
 * KEY NAMES TO X KEYSYMS (POD-7526).
 *
 * `podium desktop key` takes xdotool-style chords, as Anthropic's computer-use
 * tool does: `Return`, `ctrl+l`, `ctrl+shift+t`, `alt+F4`, `super`. Names are
 * matched without case, with the common aliases (`enter`, `esc`, `cmd`,
 * `pgdn`, `arrowleft`); a single character is that character's keysym.
 * `podium desktop type` maps each character of its text the same way.
 */

const NAMED: Record<string, number> = {
  backspace: 0xff08,
  tab: 0xff09,
  linefeed: 0xff0a,
  clear: 0xff0b,
  return: 0xff0d,
  enter: 0xff0d,
  pause: 0xff13,
  scroll_lock: 0xff14,
  sys_req: 0xff15,
  escape: 0xff1b,
  esc: 0xff1b,
  delete: 0xffff,
  del: 0xffff,
  home: 0xff50,
  left: 0xff51,
  up: 0xff52,
  right: 0xff53,
  down: 0xff54,
  arrowleft: 0xff51,
  arrowup: 0xff52,
  arrowright: 0xff53,
  arrowdown: 0xff54,
  prior: 0xff55,
  page_up: 0xff55,
  pageup: 0xff55,
  pgup: 0xff55,
  next: 0xff56,
  page_down: 0xff56,
  pagedown: 0xff56,
  pgdn: 0xff56,
  end: 0xff57,
  begin: 0xff58,
  select: 0xff60,
  print: 0xff61,
  execute: 0xff62,
  insert: 0xff63,
  ins: 0xff63,
  undo: 0xff65,
  redo: 0xff66,
  menu: 0xff67,
  find: 0xff68,
  cancel: 0xff69,
  help: 0xff6a,
  break: 0xff6b,
  num_lock: 0xff7f,
  kp_enter: 0xff8d,
  kp_add: 0xffab,
  kp_subtract: 0xffad,
  kp_multiply: 0xffaa,
  kp_divide: 0xffaf,
  kp_decimal: 0xffae,
  shift: 0xffe1,
  shift_l: 0xffe1,
  shift_r: 0xffe2,
  ctrl: 0xffe3,
  control: 0xffe3,
  control_l: 0xffe3,
  control_r: 0xffe4,
  caps_lock: 0xffe5,
  capslock: 0xffe5,
  // The browser's Meta is the Windows/Command key: Super, as xdotool's `super`.
  meta: 0xffeb,
  meta_l: 0xffe7,
  contextmenu: 0xff67,
  alt: 0xffe9,
  alt_l: 0xffe9,
  alt_r: 0xffea,
  super: 0xffeb,
  super_l: 0xffeb,
  super_r: 0xffec,
  cmd: 0xffeb,
  win: 0xffeb,
  space: 0x20,
  minus: 0x2d,
  plus: 0x2b,
  equal: 0x3d,
  comma: 0x2c,
  period: 0x2e,
  slash: 0x2f,
  backslash: 0x5c,
  semicolon: 0x3b,
  apostrophe: 0x27,
  grave: 0x60,
  bracketleft: 0x5b,
  bracketright: 0x5d,
  exclam: 0x21,
  at: 0x40,
  numbersign: 0x23,
  dollar: 0x24,
  percent: 0x25,
  asciicircum: 0x5e,
  ampersand: 0x26,
  asterisk: 0x2a,
  parenleft: 0x28,
  parenright: 0x29,
  underscore: 0x5f,
  quotedbl: 0x22,
  colon: 0x3a,
  less: 0x3c,
  greater: 0x3e,
  question: 0x3f,
  bar: 0x7c,
  braceleft: 0x7b,
  braceright: 0x7d,
  asciitilde: 0x7e,
  audiovolumemute: 0x1008ff12,
  audiolowervolume: 0x1008ff11,
  audioraisevolume: 0x1008ff13,
}

for (let n = 1; n <= 24; n++) NAMED[`f${n}`] = 0xffbe + n - 1
for (let n = 0; n <= 9; n++) NAMED[`kp_${n}`] = 0xffb0 + n

/** Modifier keysyms, which a chord holds while its last key is pressed. */
export const MODIFIER_KEYSYMS = new Set([
  0xffe1, 0xffe2, 0xffe3, 0xffe4, 0xffe7, 0xffe8, 0xffe9, 0xffea, 0xffeb, 0xffec,
])

/** The keysym that types `char`, or undefined for a control character. */
export function keysymForChar(char: string): number | undefined {
  if (char === '\n' || char === '\r') return 0xff0d
  if (char === '\t') return 0xff09
  if (char === '\b') return 0xff08
  const code = char.codePointAt(0)
  if (code === undefined) return undefined
  if (code >= 0x20 && code <= 0x7e) return code
  if (code >= 0xa0 && code <= 0xff) return code
  if (code < 0x20 || code === 0x7f) return undefined
  return 0x0100_0000 | code
}

/** One key name's keysym, or undefined. */
export function keysymForName(name: string): number | undefined {
  if (name.length === 0) return undefined
  const named = NAMED[name.toLowerCase()]
  if (named !== undefined) return named
  if ([...name].length === 1) return keysymForChar(name)
  // `0x...` keysym literal, as xdotool accepts.
  if (/^0x[0-9a-f]+$/i.test(name)) return Number.parseInt(name, 16)
  return undefined
}

/**
 * A chord such as `ctrl+shift+t` as keysyms, modifiers first. `+` alone (or as
 * the last key, `ctrl++`) is the plus key. Throws a sentence for an unknown name.
 */
export function parseChord(chord: string): number[] {
  const trimmed = chord.trim()
  if (trimmed === '') throw new Error('a key is required, e.g. Return or ctrl+l')
  const parts =
    trimmed === '+'
      ? ['+']
      : trimmed.endsWith('++')
        ? [...trimmed.slice(0, -2).split('+'), '+']
        : trimmed.split('+')
  return parts.map((part) => {
    const keysym = keysymForName(part.trim())
    if (keysym === undefined) {
      throw new Error(
        `unknown key "${part}" in "${chord}" (use xdotool names: Return, Tab, Escape, BackSpace, ctrl, shift, alt, super, Left, F5, a, …)`,
      )
    }
    return keysym
  })
}
