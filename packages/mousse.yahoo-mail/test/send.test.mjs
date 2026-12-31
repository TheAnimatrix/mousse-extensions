import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseMessage, bodiesOf } from '../lib/mime-parse.mjs'
import { message, withFile } from './fake-yahoo.mjs'
import { EMAIL, headerOf, setup } from './helpers.mjs'

const parsed = (sent) => parseMessage(Buffer.from(sent.data, 'utf8'))
const text = (sent) => bodiesOf(parsed(sent)).text

test('a new mail goes out once, with Bcc only in the envelope, and comes back with its id from Sent', async (t) => {
  const { store, call } = await setup(t)
  const result = await call('send_message', { to: ['asha@example.com'], cc: ['c@example.com'], bcc: ['hidden@example.com'], subject: 'Hello ✓', body: 'Line\n.dot' })
  assert.equal(store.sent.length, 1)
  const [sent] = store.sent
  assert.equal(sent.from, EMAIL)
  assert.deepEqual(sent.recipients, ['asha@example.com', 'c@example.com', 'hidden@example.com'])
  assert.ok(!/hidden|^bcc/im.test(sent.data))
  assert.equal(text(sent), 'Line\n.dot')
  assert.equal(parsed(sent).headers.find((h) => h.name === 'Subject').value, 'Hello ✓')
  assert.ok(headerOf(sent.data, 'Date'))
  assert.equal(result.sent, true)
  assert.equal(result.id, store.in('Sent')[0].id)
  assert.equal(store.in('Sent').length, 1, 'no second copy is filed')
})

test('a Sent copy that is late does not make the send look failed', async (t) => {
  const { store, call } = await setup(t, { smtp: { fileAfterMs: Infinity } })
  const result = await call('send_message', { to: ['a@example.com'], subject: 's', body: 'b' })
  assert.equal(result.sent, true)
  assert.equal(result.id, undefined)
  assert.match(result.note, /^Sent\. Yahoo puts the copy in Sent/)
  assert.equal(store.sent.length, 1)
})

test('a reply goes to the sender in the thread, and marks the original answered', async (t) => {
  const { store, call } = await setup(t)
  const m = store.add(message({ subject: 'Shop', messageId: '<1@x>', extraHeaders: ['Cc: ravi@example.com, ME@yahoo.com', 'References: <0@x>'], to: `${EMAIL}, meera@example.com` }))
  const result = await call('reply', { messageId: m.id, body: 'Yes' })
  assert.deepEqual(store.sent[0].recipients, ['asha@example.com'])
  assert.equal(headerOf(store.sent[0].data, 'Subject'), 'Re: Shop')
  assert.equal(headerOf(store.sent[0].data, 'In-Reply-To'), '<1@x>')
  assert.equal(headerOf(store.sent[0].data, 'References'), '<0@x> <1@x>')
  assert.equal(result.threadId, String(m.thread))
  assert.ok(m.flags.has('\\Answered'))
  await call('reply', { messageId: m.id, body: 'All', replyAll: true })
  assert.deepEqual(store.sent[1].recipients, ['asha@example.com', 'meera@example.com', 'ravi@example.com'])
})

test('Reply-To wins over From; replying to your own mail goes to its recipients', async (t) => {
  const { store, call } = await setup(t)
  const list = store.add(message({ extraHeaders: ['Reply-To: list@example.com'] }))
  const mine = store.add(message({ from: EMAIL, to: 'asha@example.com' }), { folder: 'Sent' })
  await call('reply', { messageId: list.id, body: 'x' })
  await call('reply', { messageId: mine.id, body: 'x' })
  assert.deepEqual(store.sent.map((s) => s.recipients), [['list@example.com'], ['asha@example.com']])
})

test('a forward carries the text, the facts and the attachment', async (t) => {
  const { store, call } = await setup(t)
  const m = store.add(withFile({ subject: 'Bill', file: 'PDF ✓', text: 'Rs 4,200' }))
  const result = await call('forward', { messageId: m.id, to: ['ravi@example.com'], body: 'Please pay' })
  const [sent] = store.sent
  assert.equal(headerOf(sent.data, 'Subject'), 'Fwd: Bill')
  assert.match(text(sent), /^Please pay\n\n----- Forwarded message -----\nFrom: Asha Rao <asha@example.com>\n[\s\S]*Rs 4,200/)
  const file = parsed(sent).parts.find((p) => p.filename === 'invoice.pdf')
  assert.equal(Buffer.from(file.body.data, 'base64url').toString(), 'PDF ✓')
  assert.equal(result.originalMessageId, m.id)
  assert.ok(m.flags.has('$Forwarded'))
})

test('a draft is sent as saved, then removed', async (t) => {
  const { store, call } = await setup(t)
  const draft = await call('create_draft', { to: ['a@example.com'], bcc: ['b@example.com'], subject: 'Plan', body: 'Text' })
  const result = await call('send_message', { draftId: draft.id })
  assert.equal(result.sent, true)
  assert.deepEqual(store.sent[0].recipients, ['a@example.com', 'b@example.com'])
  assert.ok(!/^bcc/im.test(store.sent[0].data))
  assert.equal(store.in('Draft').length, 0)
  assert.equal(result.id, store.in('Sent')[0].id)
})

test('when Yahoo refuses a mail, nothing went out and the draft stays', async (t) => {
  const { store, call, refused } = await setup(t, { smtp: { answer: (verb) => (verb === 'MESSAGE' ? '554 Message not allowed - [PH01] Email not accepted for policy reasons.' : undefined) } })
  const draft = await call('create_draft', { to: ['a@example.com'], subject: 'Plan', body: 'Text' })
  assert.match(await refused('send_message', { draftId: draft.id }), /nothing went out.*policy reasons/)
  assert.equal(store.sent.length, 0)
  assert.equal(store.in('Draft').length, 1)
})

test('a connection lost after the last byte says it may have gone out', async (t) => {
  const { refused } = await setup(t, { smtp: { answer: (verb) => (verb === 'MESSAGE' ? null : undefined) } })
  assert.match(await refused('send_message', { to: ['a@example.com'], body: 'x' }), /may or may not have gone out.*Look in the Sent folder/)
})

test('a connection lost earlier, a refused password, a limit and a refused recipient each say what they are', async (t) => {
  for (const [verb, answer, want] of [
    ['MAIL', null, /Couldn't reach Yahoo's mail server/],
    ['AUTH', '535 5.7.0 Authentication failed', /no longer accepts the app password.*press Reconnect/],
    ['AUTH', '451 4.3.2 Try again later', /limiting me@yahoo.com for now/],
    ['RCPT', '550 no such user', /nothing went out.*no such user/]
  ]) {
    const { store, refused } = await setup(t, { smtp: { answer: (v) => (v === verb ? answer : undefined) } })
    assert.match(await refused('send_message', { to: ['a@example.com'], body: 'x' }), want)
    assert.equal(store.sent.length, 0)
  }
})

test('nothing is sent without a recipient, a text for a reply, or a real address', async (t) => {
  const { store, refused } = await setup(t)
  const m = store.add(message({}))
  assert.match(await refused('send_message', { body: 'x' }), /Add at least one recipient/)
  assert.match(await refused('reply', { messageId: m.id }), /Write the reply/)
  assert.match(await refused('forward', { messageId: m.id, to: ['not an address'] }), /isn't an email address/)
  assert.match(await refused('send_message', { to: ['a@example.com\r\nBcc: x@evil.example'], body: 'x' }), /isn't an email address/)
  assert.equal(store.sent.length, 0)
})
