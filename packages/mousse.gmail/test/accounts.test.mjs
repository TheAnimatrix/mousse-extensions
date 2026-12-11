import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAccounts } from '../lib/accounts.mjs'

const legacy = { GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'secret', GMAIL_REFRESH_TOKEN: 'refresh' }

test('reads the accounts setting and its default', () => {
  const { accounts, defaultAccount, problem } = parseAccounts({
    GMAIL_ACCOUNTS: JSON.stringify({
      v: 1,
      default: 'Work@Example.com',
      accounts: [
        { email: 'me@example.com', method: 'google', clientId: 'c1', clientSecret: 's1', refreshToken: 'r1', scopes: ['a'], addedAt: '2026-12-11T00:00:00Z' },
        { email: 'work@example.com', method: 'google', clientId: 'c2', clientSecret: 's2', refreshToken: 'r2' },
        { email: 'old@example.com', method: 'app-password', appPassword: 'pw' }
      ]
    })
  })
  assert.equal(problem, undefined)
  assert.deepEqual(accounts.map((a) => [a.email, a.method]), [['me@example.com', 'google'], ['work@example.com', 'google'], ['old@example.com', 'app-password']])
  assert.equal(defaultAccount.email, 'work@example.com')
  assert.equal(accounts[0].refreshToken, 'r1')
  assert.deepEqual(accounts[0].scopes, ['a'])
  assert.equal(accounts[2].refreshToken, undefined)
})

test('the first account is the default when the default is missing or unknown', () => {
  const rows = [{ email: 'a@example.com', clientId: 'c', clientSecret: 's', refreshToken: 'r' }, { email: 'b@example.com', clientId: 'c', clientSecret: 's', refreshToken: 'r' }]
  assert.equal(parseAccounts({ GMAIL_ACCOUNTS: JSON.stringify({ v: 1, accounts: rows }) }).defaultAccount.email, 'a@example.com')
  assert.equal(parseAccounts({ GMAIL_ACCOUNTS: JSON.stringify({ v: 1, default: 'z@example.com', accounts: rows }) }).defaultAccount.email, 'a@example.com')
})

test('skips rows without an email and repeated emails', () => {
  const { accounts } = parseAccounts({
    GMAIL_ACCOUNTS: JSON.stringify({ v: 1, accounts: [{ method: 'google' }, { email: 'a@example.com' }, { email: 'A@example.com' }, null] })
  })
  assert.deepEqual(accounts.map((a) => a.email), ['a@example.com'])
  assert.equal(accounts[0].method, 'google')
})

test('empty or missing setting means nobody signed in', () => {
  for (const env of [{}, { GMAIL_ACCOUNTS: '' }, { GMAIL_ACCOUNTS: '  ' }, { GMAIL_ACCOUNTS: '{"v":1,"accounts":[]}' }]) {
    const parsed = parseAccounts(env)
    assert.deepEqual(parsed.accounts, [])
    assert.equal(parsed.defaultAccount, undefined)
    assert.equal(parsed.problem, undefined)
  }
})

test('a broken setting is reported, not thrown', () => {
  assert.equal(parseAccounts({ GMAIL_ACCOUNTS: '{nope' }).problem, 'not valid JSON')
  assert.equal(parseAccounts({ GMAIL_ACCOUNTS: '{"v":1}' }).problem, 'no account list')
})

test('older single-account settings become one account with its email unknown', () => {
  const { accounts, defaultAccount, problem } = parseAccounts(legacy)
  assert.equal(accounts.length, 1)
  assert.equal(problem, undefined)
  assert.equal(defaultAccount, accounts[0])
  assert.deepEqual({ ...accounts[0] }, { key: 'legacy', email: undefined, method: 'google', clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh', scopes: [], legacy: true })
})

test('the accounts setting wins over older settings; older settings fill in when it is empty or broken', () => {
  const both = parseAccounts({ ...legacy, GMAIL_ACCOUNTS: JSON.stringify({ v: 1, accounts: [{ email: 'a@example.com', clientId: 'c', clientSecret: 's', refreshToken: 'r' }] }) })
  assert.deepEqual(both.accounts.map((a) => a.email), ['a@example.com'])
  assert.equal(parseAccounts({ ...legacy, GMAIL_ACCOUNTS: '' }).accounts[0].legacy, true)
  const broken = parseAccounts({ ...legacy, GMAIL_ACCOUNTS: '{nope' })
  assert.equal(broken.accounts[0].legacy, true)
  assert.equal(broken.problem, undefined)
  assert.equal(parseAccounts({ GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'secret' }).accounts.length, 0)
})
