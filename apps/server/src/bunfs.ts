/** Whether a module URL belongs to Bun's compiled executable filesystem. */
export function isCompiledBunfsUrl(url: string): boolean {
  const lower = url.toLowerCase()
  return lower.includes('/$bunfs/') || lower.includes('~bun') || lower.includes('%7ebun')
}
