import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { settle, ZoomableImage, zoomAbout } from './ZoomableImage.web'

afterEach(cleanup)

const box = { width: 400, height: 800 }
const fitted = { width: 400, height: 300 }

it('keeps the point under the fingers in place while zooming', () => {
  const zoomed = zoomAbout({ scale: 1, x: 0, y: 0 }, 2, { x: 100, y: 50 })
  // The picture point at (100, 50) is drawn at 2 × its offset plus the shift.
  expect({ x: 100 * 2 + zoomed.x, y: 50 * 2 + zoomed.y }).toEqual({ x: 100, y: 50 })
})

it('never leaves a gap at an edge the picture can cover, and centres the other axis', () => {
  const wide = settle({ scale: 2, x: 900, y: 900 }, fitted, box, 4)
  expect(wide).toEqual({ scale: 2, x: 200, y: 0 })
  expect(settle({ scale: 0.5, x: 40, y: 40 }, fitted, box, 4)).toEqual({ scale: 1, x: 0, y: 0 })
  expect(settle({ scale: 9, x: 0, y: 0 }, fitted, box, 4).scale).toBe(4)
})

it('says that a picture could not be loaded instead of showing nothing', () => {
  const onError = vi.fn()
  render(<ZoomableImage source={{ uri: 'https://x.test/a.png' }} label="Shot" onError={onError} />)
  expect(screen.getByText('Loading…')).toBeTruthy()
  fireEvent.error(screen.getByAltText('Shot'))
  expect(screen.getByText('This image could not be loaded.')).toBeTruthy()
  expect(onError).toHaveBeenCalledOnce()
})
