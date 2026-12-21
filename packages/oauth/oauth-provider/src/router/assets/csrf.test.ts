import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '@atproto/oauth-provider-api'
import { setupCsrfToken, validateCsrfToken } from './csrf.js'

/**
 * The CSRF cookie is Secure unless the caller says otherwise: an http issuer
 * (a local dev-env) must leave it unset, because Safari rejects a Secure
 * cookie on http://localhost, as for the device cookies.
 */

function exchange(headers: Record<string, string> = {}) {
  const req = new IncomingMessage(new Socket())
  req.headers = headers
  const res = new ServerResponse(req)
  return { req, res }
}

function csrfCookie(res: ServerResponse): string {
  const header = res.getHeader('set-cookie')
  const cookies = Array.isArray(header) ? header : [String(header)]
  const cookie = cookies.find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`))
  if (!cookie) throw new Error(`no ${CSRF_COOKIE_NAME} cookie was set`)
  return cookie
}

const TOKEN = 'a'.repeat(24)

describe('setupCsrfToken', () => {
  it('sets a Secure cookie by default', async () => {
    const { req, res } = exchange()
    await setupCsrfToken(req, res)
    expect(csrfCookie(res)).toMatch(/;\s*Secure/i)
  })

  it('leaves Secure out when asked to', async () => {
    const { req, res } = exchange()
    await setupCsrfToken(req, res, false)
    expect(csrfCookie(res)).not.toMatch(/;\s*Secure/i)
  })
})

describe('validateCsrfToken', () => {
  it('refreshes the cookie without Secure when asked to', async () => {
    const { req, res } = exchange({
      cookie: `${CSRF_COOKIE_NAME}=${TOKEN}`,
      [CSRF_HEADER_NAME]: TOKEN,
    })
    await validateCsrfToken(req, res, false)
    expect(csrfCookie(res)).toBe(
      `${CSRF_COOKIE_NAME}=${TOKEN}; Path=/; SameSite=Lax`,
    )
  })

  it('still refuses a request without the header', async () => {
    const { req, res } = exchange({ cookie: `${CSRF_COOKIE_NAME}=${TOKEN}` })
    await expect(validateCsrfToken(req, res, false)).rejects.toThrow(
      'Missing CSRF header',
    )
  })
})
