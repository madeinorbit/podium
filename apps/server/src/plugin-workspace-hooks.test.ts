import { asWorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { openPluginHooks } from './plugin-workspace-hooks'
import type { PodiumPlugin } from './plugins'

const ID = asWorkspaceId('ws_plugin_hooks')

function plugin(name: string, onWorkspace?: PodiumPlugin['onWorkspace']): PodiumPlugin {
  return { name, register: () => undefined, ...(onWorkspace ? { onWorkspace } : {}) }
}

const open = (plugins: PodiumPlugin[]) =>
  openPluginHooks(plugins, ID, (each) =>
    each.onWorkspace?.({ id: ID } as Parameters<NonNullable<PodiumPlugin['onWorkspace']>>[0]),
  )

describe('openPluginHooks', () => {
  it('calls each hook in order and ends them in reverse, once', () => {
    const calls: string[] = []
    const end = open([
      plugin('first', () => {
        calls.push('open first')
        return () => calls.push('end first')
      }),
      plugin('no hook'),
      plugin('no end', () => {
        calls.push('open no end')
      }),
      plugin('second', () => {
        calls.push('open second')
        return () => calls.push('end second')
      }),
    ])
    expect(calls).toEqual(['open first', 'open no end', 'open second'])
    end()
    end()
    expect(calls).toEqual(['open first', 'open no end', 'open second', 'end second', 'end first'])
  })

  it('a hook that throws ends the hooks before it and fails, naming the plugin', () => {
    const calls: string[] = []
    expect(() =>
      open([
        plugin('first', () => () => calls.push('end first')),
        plugin('broken', () => {
          throw new Error('broken hook')
        }),
        plugin('after', () => {
          calls.push('open after')
        }),
      ]),
    ).toThrow(`plugin broken failed to open workspace ${ID}`)
    expect(calls).toEqual(['end first'])
  })

  it('an end that throws does not stop the other ends', () => {
    const calls: string[] = []
    const end = open([
      plugin('first', () => () => calls.push('end first')),
      plugin('broken end', () => () => {
        throw new Error('broken end')
      }),
    ])
    end()
    expect(calls).toEqual(['end first'])
  })
})
