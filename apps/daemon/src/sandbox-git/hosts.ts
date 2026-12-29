/** Hosts whose `git@host:` addresses a sandbox always fetches over https (POD-9341). */
export const WELL_KNOWN_SSH_REWRITE_HOSTS = [
  'github.com',
  'gitlab.com',
  'bitbucket.org',
  'codeberg.org',
] as const
