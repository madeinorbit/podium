/**
 * THIS MACHINE'S OWN GIT LOGIN AND IDENTITY, FOR ITS MEMBER'S CLOUD SANDBOX (POD-9341).
 *
 * `git.credential.export` is a secret query: the server asks it only when the member allowed it,
 * only over a link that may carry a login file. The machine's own git answers (`git credential
 * fill`, with whatever helper the person set up), and for GitHub the GitHub CLI's login when git
 * has none. Nothing is prompted: a helper that would open a window is told not to, and a
 * question nobody answers is ended. Never logged, and an error names no output.
 *
 * Git runs in a folder that is no repository, so a checkout's own config cannot add a helper.
 */
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import {
  type GitCredentialAsk,
  GitCredentialExportAnswer,
  GitIdentityAnswer,
} from '@podium/protocol/daemon'
import { registerQueryKind } from '../machine-queries/kinds'

const STEP_LIMIT_MS = 6_000
const OUTPUT_MAX_BYTES = 64 * 1024

const NOT_FOUND: GitCredentialExportAnswer = { found: false }

/** Never ask a person: no terminal, no askpass program, no window. */
const quietEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  GH_PROMPT_DISABLED: '1',
  LC_ALL: 'C',
})

export type DonorStep = (
  file: string,
  argv: readonly string[],
  input: string,
  signal: AbortSignal | undefined,
) => Promise<string | undefined>

/** One program with `input` on stdin; its stdout, or undefined when it failed or took too long. */
export const runDonorStep: DonorStep = (file, argv, input, signal) =>
  new Promise((resolve) => {
    const limit = AbortSignal.timeout(STEP_LIMIT_MS)
    const child = spawn(file, [...argv], {
      cwd: tmpdir(),
      env: quietEnv(),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.length > OUTPUT_MAX_BYTES) child.kill('SIGKILL')
    })
    child.on('error', () => resolve(undefined))
    child.on('close', (code) => resolve(code === 0 ? output : undefined))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })

/** The `key=value` lines git's credential protocol speaks. */
export function credentialAttributes(text: string): Map<string, string> {
  const attributes = new Map<string, string>()
  for (const line of text.split('\n')) {
    const cut = line.indexOf('=')
    if (cut > 0) attributes.set(line.slice(0, cut), line.slice(cut + 1).replace(/\r$/, ''))
  }
  return attributes
}

export async function exportGitCredential(
  ask: GitCredentialAsk,
  signal?: AbortSignal,
  step: DonorStep = runDonorStep,
): Promise<GitCredentialExportAnswer> {
  // The ask's shape allows no line break, so these lines cannot carry another attribute.
  const question = [
    `protocol=${ask.protocol}`,
    `host=${ask.host}`,
    ...(ask.path ? [`path=${ask.path}`] : []),
    '',
    '',
  ].join('\n')
  const filled = await step('git', ['credential', 'fill'], question, signal)
  if (filled !== undefined) {
    const attributes = credentialAttributes(filled)
    const answer = GitCredentialExportAnswer.safeParse({
      found: true,
      username: attributes.get('username'),
      password: attributes.get('password'),
    })
    // A helper may answer for another host than it was asked: only this one's login goes out.
    const sameHost = (attributes.get('host') ?? ask.host) === ask.host
    if (sameHost && answer.success && answer.data.username && answer.data.password) {
      return answer.data
    }
  }
  const token = (await step('gh', ['auth', 'token', '--hostname', ask.host], '', signal))?.trim()
  if (!token) return NOT_FOUND
  const answer = GitCredentialExportAnswer.safeParse({
    found: true,
    username: 'x-access-token',
    password: token,
  })
  return answer.success ? answer.data : NOT_FOUND
}

export async function readGitIdentity(
  signal?: AbortSignal,
  step: DonorStep = runDonorStep,
): Promise<GitIdentityAnswer> {
  const [name, email] = await Promise.all(
    ['user.name', 'user.email'].map(async (key) =>
      (await step('git', ['config', '--global', '--get', key], '', signal))?.trim(),
    ),
  )
  const answer: { name?: string; email?: string } = {}
  if (GitIdentityAnswer.shape.name.safeParse(name || undefined).success && name) answer.name = name
  if (GitIdentityAnswer.shape.email.safeParse(email || undefined).success && email)
    answer.email = email
  return answer
}

registerQueryKind(
  MACHINE_QUERY_KINDS.gitCredentialExport,
  async (request, ctx) => await exportGitCredential(request, ctx.signal),
)
registerQueryKind(
  MACHINE_QUERY_KINDS.gitIdentity,
  async (_request, ctx) => await readGitIdentity(ctx.signal),
)
