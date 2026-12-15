import { describe, expect, it } from 'vitest'
import { shellHeaders } from './shell-headers'

describe.each([false, true])('shell headers (hosted: %s)', (hosted) => {
  it('restricts form submissions to the same origin', () => {
    const headers = shellHeaders('<html></html>', 'https://podium.example.com', { hosted })
    expect(headers['content-security-policy']?.split('; ')).toContain("form-action 'self'")
  })
})
