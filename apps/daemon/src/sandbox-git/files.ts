/**
 * WHAT A SANDBOX'S GIT AND GH READ (POD-9341): one git config file of Podium's own, included from
 * the user's, and a `gh` in front of the real one. Neither holds a login: both name the command
 * that asks for one.
 */
import { WELL_KNOWN_SSH_REWRITE_HOSTS } from './hosts'

const configString = (value: string): string =>
  `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/** One word of a POSIX shell command. */
export const shellWord = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`

export interface GitConfigFacts {
  /** The words of `podium git-credential --socket …`. */
  readonly helper: readonly string[]
  readonly identity?: { readonly name: string; readonly email: string } | undefined
  /** Hosts besides the well-known ones whose ssh addresses are fetched over https. */
  readonly hosts: readonly string[]
}

export function gitConfigText({ helper, identity, hosts }: GitConfigFacts): string {
  const command = `!${helper.map(shellWord).join(' ')}`
  const lines = [
    '# Written by Podium for this cloud sandbox. It holds no login: git asks Podium for each one.',
    '[credential]',
    // An empty helper drops every helper configured before it: nothing here may store a login.
    '\thelper = ""',
    `\thelper = ${configString(command)}`,
    // The whole address, so a login can be for one repository.
    '\tuseHttpPath = true',
  ]
  if (identity) {
    lines.push(
      '[user]',
      `\tname = ${configString(identity.name)}`,
      `\temail = ${configString(identity.email)}`,
    )
  }
  for (const host of new Set([...WELL_KNOWN_SSH_REWRITE_HOSTS, ...hosts])) {
    lines.push(
      `[url ${configString(`https://${host}/`)}]`,
      `\tinsteadOf = ${configString(`git@${host}:`)}`,
      `\tinsteadOf = ${configString(`ssh://git@${host}/`)}`,
    )
  }
  return `${lines.join('\n')}\n`
}

/**
 * `gh` in front of the real one: it asks Podium for a login and gives it to this one process, in
 * its environment only. A person's own `GH_TOKEN` wins. Without a login the real `gh` runs all
 * the same, after the sentence that says what is missing.
 */
export function ghWrapperText(helper: readonly string[], folder: string): string {
  return [
    '#!/bin/sh',
    '# Written by Podium for this cloud sandbox: gh with a login from Podium, stored nowhere.',
    'real=',
    'old_ifs=$IFS',
    'IFS=:',
    'for dir in $PATH; do',
    `  case "$dir" in ''|${shellWord(folder)}) continue ;; esac`,
    '  if [ -x "$dir/gh" ]; then real="$dir/gh"; break; fi',
    'done',
    'IFS=$old_ifs',
    'if [ -z "$real" ]; then echo "gh is not installed in this sandbox." >&2; exit 127; fi',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: evaluated by the generated shell script.
    'if [ -z "${GH_TOKEN:-}${GITHUB_TOKEN:-}${GH_ENTERPRISE_TOKEN:-}" ]; then',
    `  if answer=$(${helper.map(shellWord).join(' ')} gh-token -- "$@") && [ -n "$answer" ]; then`,
    // `<host> <token>`: the token is given for its own host alone.
    '    host=${answer%% *}',
    '    token=${answer#* }',
    '    case "$host" in',
    '      github.com|*.ghe.com) export GH_HOST="$host" GH_TOKEN="$token" ;;',
    '      *) export GH_HOST="$host" GH_ENTERPRISE_TOKEN="$token" ;;',
    '    esac',
    '  fi',
    'fi',
    'exec "$real" "$@"',
    '',
  ].join('\n')
}
