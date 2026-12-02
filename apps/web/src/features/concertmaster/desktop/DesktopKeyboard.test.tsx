import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DesktopKeyboard } from './DesktopKeyboard'

describe('desktop phone keyboard', () => {
  it('sends committed IME text once and routes control keys separately', () => {
    const text = vi.fn(), key = vi.fn()
    render(<DesktopKeyboard onText={text} onKey={key} />)
    const field = screen.getByLabelText('Type into the desktop')
    fireEvent.compositionStart(field)
    fireEvent.change(field, { target: { value: '日本語' } })
    expect(text).not.toHaveBeenCalled()
    fireEvent.compositionEnd(field)
    expect(text).toHaveBeenCalledExactlyOnceWith('日本語')
    fireEvent.change(field, { target: { value: '' } })
    expect(text).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(key).toHaveBeenCalledExactlyOnceWith('Enter')
  })
})
