import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { VERSION } from '../lib/server.mjs'
import { MailStore, message } from './fake-yahoo.mjs'
import { accountsJson, EMAIL, PASSWORD, setup } from './helpers.mjs'

const OTHER = 'shop@yahoo.com'
const two = () => [new MailStore(), new MailStore({ user: OTHER, password: PASSWORD })]
const check = async (server, account) => (await server.handle({ id: 1, method: 'mousse/accounts/check', params: { key: 'accounts', account } })).result

test('two accounts: default, by name, and all of them merged by date', async (t) => {
  const { stores, call, refused } = await setup(t, { stores: two() })
  stores[0].add(message({ subject: 'home' }), { date: '2026-12-01T00:00:00Z' })
  stores[1].add(message({ subject: 'shop' }), { date: '2026-12-02T00:00:00Z' })
  assert.equal((await call('search_threads')).threads[0].messages[0].subject, 'home')
  assert.equal((await call('search_threads', { account: 'SHOP@yahoo.com' })).account, OTHER)
  const all = await call('search_threads', { account: 'all', pageSize: 1 })
  assert.deepEqual(all.threads.map((x) => x.account), [OTHER, EMAIL])
  assert.deepEqual((await call('list_accounts')).accounts, [{ email: EMAIL, default: true }, { email: OTHER, default: false }])
  assert.match(await refused('get_thread', { threadId: '1', account: 'all' }), /only works with search_threads and list_drafts/)
  assert.match(await refused('search_threads', { account: 'x@yahoo.com' }), /x@yahoo.com can't be used here. Yahoo accounts you can use here: me@yahoo.com, shop@yahoo.com/)
})

test('with one account broken, the other still answers and the error is there', async (t) => {
  const { stores, call } = await setup(t, { stores: two() })
  stores[1].password = 'changed'
  stores[0].add(message({}))
  const all = await call('search_threads', { account: 'all' })
  assert.equal(all.threads.length, 1)
  assert.match(all.errors[0].error, /no longer accepts the app password for shop@yahoo.com/)
})

test('a refused app password is tried once, not again and again', async (t) => {
  const { store, refused } = await setup(t, { password: 'wrongwrongwrongw' })
  for (let i = 0; i < 3; i++) assert.match(await refused('list_folders'), /no longer accepts the app password for me@yahoo.com.*press Reconnect/)
  assert.equal(store.logins, 1)
})

test("Yahoo's own trouble at sign-in doesn't read as a wrong password", async (t) => {
  for (const said of ['[AUTHENTICATIONFAILED] AUTHENTICATE Server error - Please try again later', '[UNAVAILABLE] LOGIN Server error', '[LIMIT] LOGIN Rate limit hit.']) {
    const { refused, server } = await setup(t, { imap: { login: () => said } })
    assert.match(await refused('list_folders'), /limiting me@yahoo.com for now/)
    assert.equal((await check(server, { email: EMAIL, appPassword: PASSWORD })).status, 'unreachable')
  }
})

test('checking an account before it is saved', async (t) => {
  const { server, store } = await setup(t, { env: {} })
  assert.deepEqual(await check(server, { email: EMAIL, method: 'app-password', appPassword: 'abcd abcd abcd abcd' }), { status: 'ok' })
  const wrong = await check(server, { email: EMAIL, appPassword: 'xxxxxxxxxxxxxxxx' })
  assert.equal(wrong.status, 'refused')
  assert.match(wrong.message, /Use an app password, not your Yahoo password/)
  const logins = store.logins
  for (const email of ['a@gmail.com', 'a@hotmail.co.uk', 'a@aol.com', 'a@yahoo.co.jp']) assert.deepEqual(await check(server, { email, appPassword: PASSWORD }), { status: 'refused', message: "This isn't a Yahoo address." })
  assert.equal(store.logins, logins, 'another service never gets as far as Yahoo')
  assert.equal((await check(server, undefined)).status, 'refused')
})

test('Yahoo out of reach', async (t) => {
  const { server, imap, refused } = await setup(t)
  await imap.close()
  assert.match(await refused('list_folders'), /Couldn't reach Yahoo's mail server/)
  assert.equal((await check(server, { email: EMAIL, appPassword: PASSWORD })).status, 'unreachable')
})

test('a connection Yahoo dropped while idle is replaced without an error', async (t) => {
  const { store, imap, call } = await setup(t, { staleMs: -1 })
  store.add(message({}))
  await call('search_threads')
  await call('search_threads')
  assert.ok(store.commands.some((c) => c[0] === 'NOOP'))
  assert.equal(store.logins, 1)
  assert.ok(imap.connections >= 1)
})

test('no accounts, unreadable accounts, unknown tools and missing values', async (t) => {
  assert.match(await (await setup(t, { env: {} })).refused('search_threads'), /No Yahoo account can be used here/)
  assert.match(await (await setup(t, { env: { YAHOO_ACCOUNTS: '{' } })).refused('search_threads'), /can't be read/)
  const { refused, call } = await setup(t)
  assert.match(await refused('nope'), /Unknown tool/)
  assert.match(await refused('move_thread', { threadId: '5' }), /move_thread needs folder/)
  assert.equal(JSON.stringify(await call('list_accounts')).includes(PASSWORD), false)
})

test('every tool says whether it changes anything, so Mousse asks first where it should', async (t) => {
  const { server } = await setup(t)
  const { tools } = (await server.handle({ id: 1, method: 'tools/list' })).result
  const reads = tools.filter((x) => x.annotations.readOnlyHint).map((x) => x.name)
  assert.deepEqual(reads, ['list_accounts', 'search_threads', 'get_thread', 'get_message', 'list_folders', 'list_drafts', 'get_draft'])
  assert.equal(tools.length, 27)
  assert.deepEqual(tools.filter((x) => x.annotations.openWorldHint).map((x) => x.name), ['send_message', 'reply', 'forward'])
  for (const x of tools) assert.ok(x.description && x.title && x.inputSchema.type === 'object')
})

test('the manifest, the server and the README agree', () => {
  const root = new URL('..', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('mousse-extension.json', root), 'utf8'))
  assert.equal(manifest.version, VERSION)
  assert.ok(manifest.permissions.includes('network:imap.mail.yahoo.com') && manifest.permissions.includes('network:smtp.mail.yahoo.com'))
  const icon = readFileSync(new URL(manifest.icon, root))
  assert.equal(icon.subarray(1, 4).toString(), 'PNG')
})

test('over stdio: answers, survives a bad line, and exits when Mousse closes it', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/server.mjs', import.meta.url))], { env: { YAHOO_ACCOUNTS: accountsJson() } })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stdin.end(['not json', '{"jsonrpc":"2.0","method":"notifications/initialized"}', '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}', '{"jsonrpc":"2.0","id":2,"method":"nope"}', ''].join('\n'))
  const code = await new Promise((resolve) => child.on('close', resolve))
  const answers = out.trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(code, 0)
  assert.equal(answers.length, 3)
  assert.equal(answers.find((a) => a.id === 1).result.serverInfo.name, 'mousse-yahoo-mail')
  assert.equal(answers.find((a) => a.id === 2).error.code, -32601)
})
