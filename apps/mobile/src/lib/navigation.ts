export const MOBILE_HOME = '/work' as const

export const MOBILE_TABS = [
  { name: 'work', title: 'Work' },
  { name: 'issues', title: 'Tasks' },
  // Pulse comes after the two that carry the work [POD-662]: it is the only one
  // you visit to decide something rather than to do something.
  { name: 'pulse', title: 'Pulse' },
  { name: 'settings', title: 'Settings' },
] as const
