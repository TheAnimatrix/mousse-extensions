import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { createGmailServer } from '../lib/server.mjs'
import { googleAccounts } from './fake-google.mjs'
import { MailStore, message, startFakeImap, startFakeSmtp } from './fake-mail.mjs'

const EMAIL = 'app@example.com'
const PASSWORD = 'abcdabcdabcdabcd'
const accountsJson = (password = PASSWORD) =>
  JSON.stringify({ v: 1, default: EMAIL, accounts: [{ email: EMAIL, method: 'app-password', appPassword: password, addedAt: '2026-12-11T00:00:00Z' }] })

let store
let imap
let smtp
let gmail
const open = []

async function setup({ password = PASSWORD, imapOptions, smtpOptions, env } = {}) {
  store = new MailStore({ user: EMAIL, password: PASSWORD })
  imap = await startFakeImap(store, imapOptions)
  smtp = await startFakeSmtp(store, smtpOptions)
  gmail = createGmailServer({ env: env ?? { GMAIL_ACCOUNTS: accountsJson(password) }, imap, smtp, boundary: () => 'BOUNDARY', sentLookupDelayMs: 5 })
  open.push(imap, smtp, gmail)
  return store
}

beforeEach(async () => {
  for (const item of open.splice(0)) await item.close()
})
after(async () => {
  for (const item of open.splice(0)) await item.close()
})

const ok = (result) => {
  assert.ok(!result.isError, result.content?.map((c) => c.text).join('\n'))
  assert.equal(result.structuredContent.account, EMAIL)
  return result.structuredContent
}
const fail = (result) => {
  assert.equal(result.isError, true, JSON.stringify(result))
  return result.content.map((c) => c.text).join('\n')
}
const hex = (m) => m.msgid.toString(16)
const thread = (m) => m.thrid.toString(16)

function seed() {
  const first = store.add({ raw: message({ from: 'Alice <alice@example.com>', subject: 'Budget', body: 'Numbers?', messageId: '<b1@example.com>' }) })
  const second = store.add({
    raw: message({ from: 'Bob <bob@example.com>', to: EMAIL, subject: 'Re: Budget', body: 'Here they are.', messageId: '<b2@example.com>', inReplyTo: '<b1@example.com>' }),
    flags: ['\\Seen']
  })
  const other = store.add({ raw: message({ from: 'news@example.com', subject: 'Weekly news', body: 'Stuff', messageId: '<n1@example.com>' }), labels: ['\\Inbox', 'Work'] })
  return { first, second, other }
}

test('a refused app password reads in plain words', async () => {
  await setup({ password: 'wrongwrongwrongw' })
  assert.equal(
    fail(await gmail.callTool('search_threads', { query: 'from:alice' })),
    `Gmail refused the app password for ${EMAIL}. Check it, or make a new one at https://myaccount.google.com/apppasswords (needs 2-Step Verification). Work accounts may block app passwords.`
  )
})

test('IMAP turned off gets its own message', async () => {
  await setup({ imapOptions: { imapDisabled: true } })
  assert.match(fail(await gmail.callTool('list_labels', {})), /^IMAP is turned off for Gmail account app@example\.com.*Forwarding and POP\/IMAP/)
})

test('an unreachable mail server is a network error', async () => {
  await setup()
  await imap.close()
  assert.match(fail(await gmail.callTool('list_labels', {})), /^Couldn't reach Gmail's mail server \(127\.0\.0\.1\) for Gmail account app@example\.com/)
})

test('search_threads sends Gmail search syntax through X-GM-RAW and groups by X-GM-THRID', async () => {
  await setup()
  const { first, second } = seed()
  const out = ok(await gmail.callTool('search_threads', { query: 'subject:budget' }))
  assert.ok(store.commands.some(([cmd, ...args]) => cmd === 'SEARCH' && args[0] === 'X-GM-RAW' && args[1] === 'subject:budget'))
  assert.equal(out.threads.length, 1)
  const [t] = out.threads
  assert.equal(t.id, thread(first))
  assert.equal(t.messageCount, 2)
  assert.deepEqual(t.messages.map((m) => m.id), [hex(first), hex(second)])
  assert.equal(t.messages[0].sender, 'alice@example.com')
  assert.equal(t.messages[0].subject, 'Budget')
  assert.ok(t.messages[0].labelIds.includes('UNREAD'))
  assert.ok(!t.messages[1].labelIds.includes('UNREAD'))
  assert.match(t.viewUrl, /authuser=app%40example\.com#all\//)
  assert.equal(out.resultCountEstimate, 2)
})

test('search_threads pages by thread, and a non-ASCII query goes as a UTF-8 literal', async () => {
  await setup()
  for (let i = 0; i < 5; i++) store.add({ raw: message({ subject: `Note ${i}`, messageId: `<n${i}@x>` }) })
  const one = ok(await gmail.callTool('search_threads', { query: 'note', pageSize: 2 }))
  assert.deepEqual(one.threads.map((t) => t.messages[0].subject), ['Note 4', 'Note 3'])
  const two = ok(await gmail.callTool('search_threads', { query: 'note', pageSize: 2, pageToken: one.nextPageToken }))
  assert.deepEqual(two.threads.map((t) => t.messages[0].subject), ['Note 2', 'Note 1'])
  const three = ok(await gmail.callTool('search_threads', { query: 'note', pageSize: 2, pageToken: two.nextPageToken }))
  assert.deepEqual(three.threads.map((t) => t.messages[0].subject), ['Note 0'])
  assert.equal(three.nextPageToken, undefined)
  ok(await gmail.callTool('search_threads', { query: 'subject:Grüße' }))
  assert.ok(store.commands.some(([cmd, ...args]) => cmd === 'SEARCH' && args.includes('CHARSET') && args.includes('subject:Grüße')))
})

test('get_thread and get_message read bodies, and ids from another account are refused', async () => {
  await setup()
  const { first, second } = seed()
  const t = ok(await gmail.callTool('get_thread', { threadId: thread(first) }))
  assert.deepEqual(t.messages.map((m) => m.plaintextBody.trim()), ['Numbers?', 'Here they are.'])
  const m = ok(await gmail.callTool('get_message', { messageId: hex(second), messageFormat: 'FULL_CONTENT' }))
  assert.equal(m.subject, 'Re: Budget')
  assert.equal(m.threadId, thread(first))
  assert.deepEqual(m.addressDisplayNames, [{ displayName: 'Bob', emailAddress: 'bob@example.com' }])
  assert.match(fail(await gmail.callTool('get_message', { messageId: 'abc123' })), /No message abc123 in this account/)
  assert.match(fail(await gmail.callTool('get_message', { messageId: '19a2-not-hex' })), /isn't a Gmail message id/)
})

test('labels: list, add and remove system and user labels through X-GM-LABELS and flags', async () => {
  await setup()
  const { first, other } = seed()
  const { labels } = ok(await gmail.callTool('list_labels', {}))
  assert.ok(labels.some((l) => l.id === 'INBOX' && l.type === 'system'))
  assert.deepEqual(labels.filter((l) => l.type === 'user').map((l) => l.name), ['Work', 'Café'])

  ok(await gmail.callTool('label_thread', { threadId: thread(first), labelIds: ['Café', 'STARRED'] }))
  const budget = store.messages.filter((m) => m.thrid === first.thrid)
  assert.ok(budget.every((m) => m.labels.has('Café') && m.flags.has('\\Flagged')))
  assert.ok(store.commands.some(([cmd, , op, list]) => cmd === 'STORE' && op === '+X-GM-LABELS.SILENT' && list.includes('Caf&AOk-')))

  ok(await gmail.callTool('unlabel_thread', { threadId: thread(first), labelIds: ['INBOX', 'UNREAD'] }))
  assert.ok(budget.every((m) => !m.labels.has('\\Inbox') && m.flags.has('\\Seen')))

  const updated = ok(await gmail.callTool('update_message_labels', { messageId: hex(other), addLabelIds: ['IMPORTANT'], removeLabelIds: ['Work'] }))
  assert.deepEqual(updated.labelIds.sort(), ['IMPORTANT', 'INBOX', 'UNREAD'])

  assert.match(fail(await gmail.callTool('label_message', { messageId: hex(other), labelIds: ['Nope'] })), /No label Nope in this account\. Labels: Work, Café/)
  assert.match(fail(await gmail.callTool('label_message', { messageId: hex(other), labelIds: ['TRASH'] })), /Use trash_\*/)

  ok(await gmail.callTool('create_label', { displayName: 'Receipts' }))
  assert.ok(store.userLabels.includes('Receipts'))
  ok(await gmail.callTool('update_label', { labelId: 'Receipts', displayName: 'Bills' }))
  assert.ok(store.userLabels.includes('Bills'))
})

test('trash and spam move mail to their folders and back', async () => {
  await setup()
  const { first, other } = seed()
  ok(await gmail.callTool('trash_thread', { threadId: thread(first) }))
  assert.ok(store.messages.filter((m) => m.thrid === first.thrid).every((m) => m.location === 'trash'))
  assert.match(ok(await gmail.callTool('untrash_thread', { threadId: thread(first) })).note, /inbox/)
  assert.ok(store.messages.filter((m) => m.thrid === first.thrid).every((m) => m.location === 'all'))
  ok(await gmail.callTool('mark_message_spam', { messageId: hex(other) }))
  assert.equal(other.location, 'spam')
  ok(await gmail.callTool('unmark_message_spam', { messageId: hex(other) }))
  assert.equal(other.location, 'all')
})

test('drafts: create, list, update and send', async () => {
  await setup()
  const { second } = seed()
  const draft = ok(await gmail.callTool('create_draft', { to: ['carol@example.com'], bcc: ['boss@example.com'], subject: 'Plan', body: 'Draft one' }))
  assert.equal(draft.subject, 'Plan')
  assert.equal(draft.id, draft.messageId)
  const listed = ok(await gmail.callTool('list_drafts', { view: 'DRAFT_VIEW_FULL' }))
  assert.deepEqual(listed.drafts.map((d) => d.plaintextBody.trim()), ['Draft one'])

  const updated = ok(await gmail.callTool('update_draft', { draftId: draft.id, body: 'Draft two' }))
  assert.notEqual(updated.id, draft.id)
  const fetched = ok(await gmail.callTool('get_draft', { draftId: updated.id }))
  assert.equal(fetched.plaintextBody.trim(), 'Draft two')
  assert.deepEqual(fetched.toRecipients, ['carol@example.com'])
  assert.equal(store.messages.filter((m) => m.labels.has('\\Draft')).length, 1)

  const sent = ok(await gmail.callTool('send_message', { draftId: updated.id }))
  assert.ok(sent.id)
  const [mail] = store.sent
  assert.deepEqual(mail.recipients.sort(), ['boss@example.com', 'carol@example.com'])
  assert.doesNotMatch(mail.data, /^Bcc:/im)
  assert.equal(store.messages.filter((m) => m.labels.has('\\Draft')).length, 0)

  const reply = ok(await gmail.callTool('create_draft', { replyToMessageId: hex(second), body: 'Thanks' }))
  assert.equal(reply.subject, 'Re: Budget')
  assert.equal(reply.threadId, second.thrid.toString(16))
})

test('send_message, reply and forward go through SMTP with Gmail ids back', async () => {
  await setup()
  const { first, second } = seed()
  const sent = ok(await gmail.callTool('send_message', { to: ['dan@example.com'], cc: ['erin@example.com'], bcc: ['hidden@example.com'], subject: 'Lunch', body: 'Noon?' }))
  const mail = store.sent.at(-1)
  assert.equal(mail.from, EMAIL)
  assert.deepEqual(mail.recipients.sort(), ['dan@example.com', 'erin@example.com', 'hidden@example.com'])
  assert.match(mail.data, /^From: app@example\.com$/m)
  assert.match(mail.data, /^Message-ID: <mousse\.[0-9a-f]+@example\.com>$/m)
  assert.doesNotMatch(mail.data, /hidden@example\.com/)
  assert.match(sent.id, /^[0-9a-f]+$/)
  assert.ok(sent.labelIds.includes('SENT'))

  const replied = ok(await gmail.callTool('reply', { messageId: hex(second), body: 'Got it', replyAll: true }))
  const r = store.sent.at(-1)
  assert.deepEqual(r.recipients, ['bob@example.com'])
  assert.match(r.data, /^In-Reply-To: <b2@example\.com>$/m)
  assert.match(r.data, /^Subject: Re: Budget$/m)
  assert.equal(replied.threadId, thread(first))

  const forwarded = ok(await gmail.callTool('forward', { messageId: hex(first), to: ['fay@example.com'], forwardText: 'FYI' }))
  assert.equal(forwarded.originalMessageId, hex(first))
  const f = store.sent.at(-1)
  assert.match(f.data, /^Subject: Fwd: Budget$/m)
  assert.match(Buffer.from(f.data.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8'), /^FYI\n\n---------- Forwarded message ---------\nFrom: Alice <alice@example.com>/)
})

test('a refused SMTP login reads like the IMAP one', async () => {
  await setup({ smtpOptions: { refuse: true } })
  assert.match(fail(await gmail.callTool('send_message', { to: ['a@example.com'], body: 'x' })), /^Gmail refused the app password for app@example\.com\./)
  assert.equal(store.sent.length, 0)
})

test('filters are not available for app-password accounts', async () => {
  await setup()
  for (const [name, args] of [
    ['list_filters', {}],
    ['create_filter', { criteria: { from: 'x' }, action: { addLabelIds: ['Work'] } }]
  ]) {
    assert.match(fail(await gmail.callTool(name, args)), /^Not available for app-password accounts; sign in with Google for this\./)
  }
})

test('list_accounts and "all" keep app-password and Google accounts apart', async () => {
  const base = JSON.parse(googleAccounts([['g@example.com', 'rt-g']], 'g@example.com'))
  base.accounts.push({ email: EMAIL, method: 'app-password', appPassword: PASSWORD, addedAt: '2026-12-11T00:00:00Z' })
  await setup({ env: { GMAIL_ACCOUNTS: JSON.stringify(base) } })
  seed()
  const listed = (await gmail.callTool('list_accounts', {})).structuredContent
  assert.deepEqual(
    listed.accounts.map((a) => [a.email, a.method, a.default]),
    [
      ['g@example.com', 'google', true],
      [EMAIL, 'app-password', false]
    ]
  )
  assert.doesNotMatch(JSON.stringify(listed), new RegExp(PASSWORD))
  const one = ok(await gmail.callTool('search_threads', { account: EMAIL, query: 'from:alice' }))
  assert.equal(one.threads.length, 1)
})
