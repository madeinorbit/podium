/** The layout harness has no server or writable commands. */
const noop = async () => ({ ok: true })
export const useCommands = () => ({ sessions: { stop: noop, resume: noop, hibernate: noop } })
