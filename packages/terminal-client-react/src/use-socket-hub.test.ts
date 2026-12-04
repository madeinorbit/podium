// @vitest-environment happy-dom
import type { WebSocketLike } from '@podium/client-core/socket-transport'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { useSocketHub } from './use-socket-hub'

it('a panel that owns its hub opens the request socket only, never a feed socket (POD-7768)', async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const opened: string[] = []
  const makeSocket = (url: string): WebSocketLike => {
    opened.push(new URL(url).pathname)
    return { send: () => {}, close: () => {}, onopen: null, onmessage: null, onclose: null }
  }
  const options = { url: 'ws://terminal.test/client', makeSocket }
  function Panel(): null {
    useSocketHub(options)
    return null
  }
  const root = createRoot(document.createElement('div'))
  await act(async () => {
    root.render(createElement(Panel))
  })
  expect(opened).toEqual(['/client'])
  await act(async () => {
    root.unmount()
  })
})
