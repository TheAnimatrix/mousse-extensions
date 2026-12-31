import assert from 'node:assert/strict'
import { createYahooServer } from '../lib/server.mjs'
import { MailStore, startFakeImap, startFakeSmtp } from './fake-yahoo.mjs'

export const EMAIL = 'me@yahoo.com'
export const PASSWORD = 'abcdabcdabcdabcd'
export const NOW = Date.UTC(2026, 11, 31, 12)

export const accountsJson = (emails = [EMAIL], password = PASSWORD) =>
  JSON.stringify({ v: 1, default: emails[0], accounts: emails.map((email) => ({ email, method: 'app-password', appPassword: password, addedAt: '2026-12-31T00:00:00Z' })) })

/** A server on fresh fakes. `t` is the test, which closes them. */
export async function setup(t, { stores = [new MailStore()], password, imap: imapOptions, smtp: smtpOptions, env, ...options } = {}) {
  const imap = await startFakeImap(stores, imapOptions)
  const smtp = await startFakeSmtp(stores, smtpOptions)
  const server = createYahooServer({ env: env ?? { YAHOO_ACCOUNTS: accountsJson(stores.map((s) => s.user), password) }, imap, smtp, sentLookupDelayMs: 5, now: () => NOW, ...options })
  t.after(async () => {
    server.close()
    await Promise.all([imap.close(), smtp.close()])
  })
  const call = async (name, args = {}) => {
    const result = await server.callTool(name, args)
    assert.ok(!result.isError, result.content?.map((c) => c.text).join('\n'))
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
    return result.structuredContent
  }
  const refused = async (name, args = {}) => {
    const result = await server.callTool(name, args)
    assert.equal(result.isError, true, JSON.stringify(result))
    return result.content[0].text
  }
  return { server, store: stores[0], stores, imap, smtp, call, refused }
}

export const headerOf = (raw, name) => new RegExp(`^${name}: (.*)$`, 'im').exec(raw.slice(0, raw.indexOf('\r\n\r\n')))?.[1]
