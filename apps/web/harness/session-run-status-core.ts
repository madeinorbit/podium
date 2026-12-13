/** The layout harness has no server or writable commands. */
export * from './settings-frame-core'

const noop = async () => ({ ok: true })
export const useCommands = () => ({ sessions: { stop: noop, resume: noop, hibernate: noop } })
