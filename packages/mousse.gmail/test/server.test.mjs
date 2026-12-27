import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { readFileSync } from 'node:fs'
import { createGmailServer, tagResult } from '../lib/server.mjs'
import { readSse } from '../lib/mcp-http.mjs'
import { googleAccounts, startFakeGoogle } from './fake-google.mjs'

const snapshot = JSON.parse(readFileSync(new URL('../lib/google-tools.json', import.meta.url), 'utf8'))
const TWO = googleAccounts([['home@example.com', 'rt-home'], ['work@example.com', 'rt-work']], 'home@example.com')

let fake
const fresh = async (options) => {
  await fake?.close()
  fake = await startFakeGoogle(options)
  return fake
}
// App-password accounts here point at a closed local port, never at Gmail.
const NOWHERE = { host: '127.0.0.1', port: 9, secure: false }
const server = (env, extra = {}) => createGmailServer({ env, ...fake.urls, boundary: () => 'BOUNDARY', imap: NOWHERE, smtp: NOWHERE, ...extra })
const data = (result) => {
  assert.ok(!result.isError, result.content?.[0]?.text)
  const fromText = JSON.parse(result.content[0].text)
  assert.deepEqual(fromText, result.structuredContent)
  return result.structuredContent
}
const errorText = (result) => {
  assert.equal(result.isError, true)
  return result.content.map((c) => c.text).join('\n')
}

before(async () => {
  fake = await startFakeGoogle()
})
after(async () => {
  await fake.close()
})

test('lists every v1self tool plus the local ones, without the network', async () => {
  const gmail = createGmailServer({ env: {}, fetch: () => assert.fail('no network while listing'), mcpUrl: 'http://invalid.invalid' })
  const answer = await gmail.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const tools = answer.result.tools
  const names = tools.map((t) => t.name)
  assert.deepEqual(names, [...snapshot.self.map((t) => t.name), 'send_message', 'reply', 'forward', 'list_accounts'])
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object')
    if (tool.name !== 'list_accounts') assert.equal(tool.inputSchema.properties.account.type, 'string', tool.name)
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', tool.name)
    assert.equal(tool.outputSchema, undefined)
  }
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
  for (const google of snapshot.self) assert.deepEqual(byName[google.name].annotations, google.annotations)
  for (const name of ['send_message', 'reply', 'forward']) {
    assert.equal(byName[name].annotations.readOnlyHint, false)
    assert.match(byName[name].description, /clearly said to send it/)
  }
  assert.equal(byName.list_accounts.annotations.readOnlyHint, true)
  assert.match(byName.search_threads.inputSchema.properties.account.description, /"all"/)
  assert.doesNotMatch(byName.get_thread.inputSchema.properties.account.description, /"all"/)
  // Google's own fields stay as they were.
  assert.deepEqual(byName.get_thread.inputSchema.required, ['threadId'])
})

test('no accounts given: every tool says to connect or choose one, and list_accounts says so too', async () => {
  const gmail = server({})
  assert.match(errorText(await gmail.callTool('search_threads', {})), /^No Gmail account can be used here: open Extensions → Gmail to connect one, or to choose which accounts may be used here\.$/)
  assert.match(errorText(await gmail.callTool('send_message', { to: ['a@example.com'] })), /^No Gmail account can be used here/)
  const listed = data(await gmail.callTool('list_accounts', {}))
  assert.deepEqual(listed.accounts, [])
  assert.match(listed.note, /^No Gmail account can be used here/)
})

test('routes to the default account, then to the one asked for, each with its own token and session', async () => {
  await fresh()
  const gmail = server({ GMAIL_ACCOUNTS: TWO })
  const first = data(await gmail.callTool('list_labels', {}))
  assert.equal(first.owner, 'rt-home')
  assert.equal(first.account, 'home@example.com')
  const second = data(await gmail.callTool('list_labels', { account: 'WORK@example.com' }))
  assert.equal(second.owner, 'rt-work')
  assert.equal(second.account, 'work@example.com')
  const third = data(await gmail.callTool('get_thread', { threadId: 't', account: 'home@example.com' }))
  assert.deepEqual(third.echo, { threadId: 't' }, 'account is not passed on to Google')

  assert.deepEqual(fake.state.tokenCalls, ['rt-home', 'rt-work'], 'one token per account, cached')
  assert.equal(fake.state.sessions, 2, 'one MCP session per account')
  const calls = fake.state.requests.filter((r) => r.path === '/mcp' && JSON.parse(r.body).method === 'tools/call')
  assert.deepEqual(calls.map((r) => r.headers['mcp-session-id']), ['session-1', 'session-2', 'session-1'])
  assert.ok(calls.every((r) => r.headers['mcp-protocol-version'] === '2025-06-18'))
})

test('an unknown account names the ones there are', async () => {
  const gmail = server({ GMAIL_ACCOUNTS: TWO })
  assert.equal(errorText(await gmail.callTool('list_labels', { account: 'x@example.com' })), "x@example.com can't be used here. Gmail accounts you can use here: home@example.com, work@example.com.")
})

test('given only some of the connected accounts: it works with those, and says nothing of the others', async () => {
  await fresh()
  // As Mousse passes them to a bot limited to one: the person's default is not among them.
  const gmail = server({ GMAIL_ACCOUNTS: googleAccounts([['work@example.com', 'rt-work']], 'home@example.com') })
  assert.deepEqual(data(await gmail.callTool('list_accounts', {})).accounts.map((a) => [a.email, a.default]), [['work@example.com', true]])
  assert.equal(data(await gmail.callTool('list_labels', {})).account, 'work@example.com')
  assert.deepEqual(data(await gmail.callTool('search_threads', { account: 'all' })).threads.map((t) => t.account), ['work@example.com'])
  const refused = async (account) => errorText(await gmail.callTool('list_labels', { account }))
  assert.equal(await refused('home@example.com'), "home@example.com can't be used here. Gmail accounts you can use here: work@example.com.")
  // An account that isn't connected at all reads the same, so nobody learns which others there are.
  assert.equal((await refused('nobody@example.com')).replace('nobody', 'home'), await refused('home@example.com'))
})

test('"all" only works on the fan-out tools', async () => {
  const gmail = server({ GMAIL_ACCOUNTS: TWO })
  assert.match(errorText(await gmail.callTool('get_thread', { threadId: 't', account: 'all' })), /only works with search_threads and list_drafts/)
  assert.match(errorText(await gmail.callTool('search_threads', { account: 'all', pageToken: 'p' })), /page token belongs to one account/)
})

test('search_threads on "all" runs each account, tags every thread and keeps page tokens per account (SSE answers)', async () => {
  await fresh()
  const gmail = server({ GMAIL_ACCOUNTS: TWO })
  const merged = data(await gmail.callTool('search_threads', { account: 'all', query: 'is:unread' }))
  assert.equal(merged.account, 'all')
  assert.deepEqual(
    merged.threads.map((t) => [t.id, t.account]),
    [
      ['rt-work-t1', 'work@example.com'], // newest first
      ['rt-home-t1', 'home@example.com']
    ]
  )
  assert.deepEqual(merged.nextPageTokens, { 'home@example.com': 'rt-home-page2', 'work@example.com': 'rt-work-page2' })
  assert.equal(merged.resultCountEstimate, 2)
  assert.equal(merged.errors, undefined)

  const drafts = data(await gmail.callTool('list_drafts', { account: 'all' }))
  assert.deepEqual(drafts.drafts.map((d) => d.account).sort(), ['home@example.com', 'work@example.com'])
})

test('"all" keeps going when one account fails, and lists the failure', async () => {
  await fresh({ tokenErrors: { 'rt-work': { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } } })
  const accounts = googleAccounts([['home@example.com', 'rt-home'], ['work@example.com', 'rt-work'], ['old@example.com', 'x', 'app-password']])
  const merged = data(await server({ GMAIL_ACCOUNTS: accounts }).callTool('search_threads', { account: 'all' }))
  assert.deepEqual(merged.threads.map((t) => t.account), ['home@example.com'])
  assert.match(merged.errors[1].error, /^Couldn't reach Gmail's mail server \(127\.0\.0\.1\) for Gmail account old@example\.com/)
  assert.deepEqual(merged.errors, [
    { account: 'work@example.com', error: 'Gmail account work@example.com was signed out by Google: open Extensions → Gmail and press Reconnect.' },
    { account: 'old@example.com', error: merged.errors[1].error }
  ])
})

test('a revoked refresh token says to sign in again', async () => {
  await fresh({ tokenErrors: { 'rt-home': { error: 'invalid_grant' } } })
  assert.equal(
    errorText(await server({ GMAIL_ACCOUNTS: TWO }).callTool('list_labels', {})),
    'Gmail account home@example.com was signed out by Google: open Extensions → Gmail and press Reconnect.'
  )
})

test('a deleted Google key says to make a new one', async () => {
  await fresh({ tokenErrors: { 'rt-home': { error: 'invalid_client', error_description: 'The OAuth client was deleted.' } } })
  assert.match(errorText(await server({ GMAIL_ACCOUNTS: TWO }).callTool('list_labels', {})), /make a new Google key/)
})

test('an expired access token is refreshed once and the call retried', async () => {
  await fresh({ expireOnce: ['at-rt-home-1'] })
  const out = data(await server({ GMAIL_ACCOUNTS: TWO }).callTool('list_labels', {}))
  assert.equal(out.owner, 'rt-home')
  assert.deepEqual(fake.state.tokenCalls, ['rt-home', 'rt-home'])
})

test('a lost session starts a new one', async () => {
  await fresh({ dropSessionOnce: true })
  const out = data(await server({ GMAIL_ACCOUNTS: TWO }).callTool('list_labels', {}))
  assert.equal(out.owner, 'rt-home')
  assert.equal(fake.state.sessions, 2)
})

test('Google failures from the MCP server are explained', async () => {
  await fresh({
    toolFailures: {
      list_labels: {
        status: 403,
        text: 'Gmail MCP API has not been used in project 42 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview?project=42 then retry.'
      },
      search_threads: { status: 403, text: 'Request had insufficient authentication scopes.' },
      create_filter: { status: 429, text: 'Quota exceeded.' },
      get_thread: { status: 200, text: 'Thread not found.' },
      get_message: { status: 200, text: 'Attachment is over your storage quota; it is disabled for preview.' }
    }
  })
  const gmail = server({ GMAIL_ACCOUNTS: TWO })
  const disabled = errorText(await gmail.callTool('list_labels', {}))
  assert.match(disabled, /Gmail MCP API is turned off/)
  assert.match(disabled, /project=42/)
  assert.match(errorText(await gmail.callTool('search_threads', {})), /didn't give Mousse the permission this needs .*allow everything Google asks for\.$/)
  assert.match(errorText(await gmail.callTool('create_filter', { criteria: {}, action: {} })), /used up/)
  const plain = errorText(await gmail.callTool('get_thread', { threadId: 'x' }))
  assert.match(plain, /Thread not found\./)
  assert.match(plain, /home@example\.com/)
  const ordinary = errorText(await gmail.callTool('get_message', { messageId: 'x' }))
  assert.match(ordinary, /storage quota; it is disabled for preview/)
  assert.doesNotMatch(ordinary, /used up|turned off/)
})

test('an SSE answer on a stream the server leaves open still comes back', async () => {
  await fresh({ sseKeepOpen: true })
  const merged = data(await server({ GMAIL_ACCOUNTS: TWO }).callTool('search_threads', {}))
  assert.equal(merged.threads[0].id, 'rt-home-t1')
})

test('calls that race on an ended session share one new session', async () => {
  await fresh()
  const gmail = server({ GMAIL_ACCOUNTS: TWO })
  data(await gmail.callTool('list_labels', {}))
  fake.state.staleSessions.add('session-1')
  const results = await Promise.all([gmail.callTool('list_labels', {}), gmail.callTool('get_thread', { threadId: 'a' }), gmail.callTool('get_thread', { threadId: 'b' })])
  for (const result of results) assert.equal(data(result).owner, 'rt-home')
  assert.equal(fake.state.sessions, 2)
})

test('older settings: the default account still works when the profile lookup fails', async () => {
  await fresh({ restFailures: { '/profile': { status: 403, body: { error: { message: 'Gmail API has not been used in project 1 before or it is disabled.' } } } } })
  const gmail = server({ GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'secret', GMAIL_REFRESH_TOKEN: 'rt-legacy' })
  const out = data(await gmail.callTool('list_labels', {}))
  assert.equal(out.owner, 'rt-legacy')
  assert.equal(out.account, 'default')
  assert.match(errorText(await gmail.callTool('list_labels', { account: 'legacy@example.com' })), /Gmail API is turned off/)
})

test('older single-account settings work, with the email read from the Gmail profile', async () => {
  await fresh({ profileEmail: 'legacy@example.com' })
  const gmail = server({ GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'secret', GMAIL_REFRESH_TOKEN: 'rt-legacy' })
  const out = data(await gmail.callTool('list_labels', {}))
  assert.equal(out.account, 'legacy@example.com')
  assert.equal(out.owner, 'rt-legacy')
  const listed = data(await gmail.callTool('list_accounts', {}))
  assert.deepEqual(listed.accounts, [{ email: 'legacy@example.com', default: true, method: 'google', note: 'From the older single-account settings.' }])
  assert.equal(data(await gmail.callTool('list_labels', { account: 'legacy@example.com' })).account, 'legacy@example.com')
})

test('list_accounts shows emails, the default and the sign-in method, never secrets', async () => {
  const accounts = googleAccounts([['home@example.com', 'rt-home'], ['old@example.com', 'x', 'app-password']], 'old@example.com')
  const out = await server({ GMAIL_ACCOUNTS: accounts }).callTool('list_accounts', {})
  const listed = data(out)
  assert.equal(listed.default, 'old@example.com')
  assert.deepEqual(
    listed.accounts.map((a) => [a.email, a.default, a.method]),
    [
      ['home@example.com', false, 'google'],
      ['old@example.com', true, 'app-password']
    ]
  )
  assert.doesNotMatch(out.content[0].text, /rt-home|csecret|cid|xxxx/)
})

test('tagResult adds the account to structured and text results', () => {
  assert.deepEqual(tagResult({ content: [{ type: 'text', text: '{"a":1}' }], structuredContent: { a: 1 } }, 'x@example.com'), {
    content: [{ type: 'text', text: '{"a":1,"account":"x@example.com"}' }],
    structuredContent: { a: 1, account: 'x@example.com' }
  })
  assert.deepEqual(tagResult({ content: [{ type: 'text', text: 'Done.' }] }, 'x@example.com').content, [
    { type: 'text', text: 'Gmail account: x@example.com' },
    { type: 'text', text: 'Done.' }
  ])
})

test('readSse picks the answer to the request out of the event stream', () => {
  const body = ': ping\n\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nid: 7\ndata: {"jsonrpc":"2.0",\ndata: "id":3,"result":{"ok":true}}\n\n'
  assert.deepEqual(readSse(body, 3), { jsonrpc: '2.0', id: 3, result: { ok: true } })
  assert.deepEqual(readSse(body.replace(/\n/g, '\r\n'), 3), { jsonrpc: '2.0', id: 3, result: { ok: true } })
})

test('stdio: initialize, list and call over JSON lines', async () => {
  const { PassThrough } = await import('node:stream')
  const { runStdio } = await import('../lib/server.mjs')
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', (chunk) => (text += chunk))
  runStdio(createGmailServer({ env: {} }), { input, output })
  input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n')
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_accounts","arguments":{}}}\n')
  input.write('not json\n')
  while (text.trim().split('\n').length < 3) await new Promise((resolve) => setTimeout(resolve, 5))
  input.end()
  const lines = text.trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 3)
  assert.equal(lines.find((l) => l.id === 1).result.serverInfo.name, 'mousse-gmail')
  assert.match(lines.find((l) => l.id === 2).result.content[0].text, /No Gmail account can be used here/)
  assert.equal(lines.find((l) => l.id === null).error.code, -32700)
})
