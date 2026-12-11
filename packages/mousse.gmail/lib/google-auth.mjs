// Access tokens from each account's refresh token, cached per account.
import { badKey, GmailError, signedOut, unreachable } from './errors.mjs'

const label = (account) => (account.email ? `Gmail account ${account.email}` : 'Your Gmail account')

export const TOKEN_URL = 'https://oauth2.googleapis.com/token'

export class TokenStore {
  constructor({ fetch = globalThis.fetch, tokenUrl = TOKEN_URL, now = () => Date.now() } = {}) {
    this.fetch = fetch
    this.tokenUrl = tokenUrl
    this.now = now
    this.cache = new Map()
    this.pending = new Map()
  }

  /** Forget the cached token of one account, so the next call asks Google again. */
  drop(account) {
    this.cache.delete(account.key)
  }

  async get(account, { force = false } = {}) {
    if (force) this.drop(account)
    const hit = this.cache.get(account.key)
    if (hit && this.now() < hit.expires - 60_000) return hit.token
    if (!this.pending.has(account.key)) {
      const job = this.refresh(account).finally(() => this.pending.delete(account.key))
      this.pending.set(account.key, job)
    }
    return this.pending.get(account.key)
  }

  async refresh(account) {
    if (!account.clientId || !account.clientSecret || !account.refreshToken) {
      throw new GmailError(
        `${label(account)} is missing part of its Google sign-in: open Extensions → Gmail and press Sign in again.`,
        { code: 'incomplete', account: account.email }
      )
    }
    let res
    try {
      res = await this.fetch(this.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: account.clientId,
          client_secret: account.clientSecret,
          refresh_token: account.refreshToken,
          grant_type: 'refresh_token'
        }),
        signal: AbortSignal.timeout(30_000)
      })
    } catch (err) {
      throw unreachable(account.email, err)
    }
    const body = await res.json().catch(() => ({}))
    if (!res.ok || !body.access_token) {
      const reason = body.error_description ? `${body.error}: ${body.error_description}` : body.error || `HTTP ${res.status}`
      if (body.error === 'invalid_grant') throw signedOut(account.email)
      if (body.error === 'invalid_client' || body.error === 'unauthorized_client') throw badKey(account.email, reason)
      throw new GmailError(`Google sign-in for ${label(account).replace(/^Your/, 'your')} failed (${reason}). Try again in a minute.`, {
        code: 'token_failed',
        account: account.email
      })
    }
    const token = body.access_token
    this.cache.set(account.key, { token, expires: this.now() + (Number(body.expires_in) || 3600) * 1000 })
    return token
  }
}
