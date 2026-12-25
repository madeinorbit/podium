import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Alert } from 'react-native'
import { afterEach, expect, it, vi } from 'vitest'
import { WebAlertHost } from './WebAlertHost'

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  impactAsync: vi.fn(),
}))
afterEach(cleanup)

// react-native-web's own Alert.alert is an empty function, so all of these were silent.
it('asks, runs the chosen answer once and closes', () => {
  render(<WebAlertHost />)
  const leave = vi.fn()
  act(() =>
    Alert.alert('Sign out?', '2 changes will be lost.', [
      { text: 'Wait', style: 'cancel' },
      { text: 'Sign out', style: 'destructive', onPress: leave },
    ]),
  )
  expect(screen.getByText('2 changes will be lost.')).toBeTruthy()
  fireEvent.click(screen.getByText('Sign out'))
  expect(leave).toHaveBeenCalledOnce()
  expect(screen.queryByText('Sign out?')).toBeNull()
})

it('shows a failure said without buttons, and Escape answers it', () => {
  render(<WebAlertHost />)
  act(() => Alert.alert('Could not switch safely', 'The server refused.'))
  expect(screen.getByText('OK')).toBeTruthy()
  fireEvent.keyUp(document, { key: 'Escape' })
  expect(screen.queryByText('Could not switch safely')).toBeNull()
})

it('queues a second alert behind the first', () => {
  render(<WebAlertHost />)
  act(() => {
    Alert.alert('First')
    Alert.alert('Second')
  })
  expect(screen.queryByText('Second')).toBeNull()
  fireEvent.click(screen.getByText('OK'))
  expect(screen.getByText('Second')).toBeTruthy()
  fireEvent.click(screen.getByText('OK'))
})
