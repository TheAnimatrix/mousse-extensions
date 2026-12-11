import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createGmailServer } from '../lib/server.mjs'
import { buildMime, encodeHeader } from '../lib/mime.mjs'
import { splitAddresses } from '../lib/gmail-rest.mjs'
import { googleAccounts, startFakeGoogle } from './fake-google.mjs'

const ACCOUNTS = googleAccounts([['me@example.com', 'rt-me'], ['work@example.com', 'rt-work']])
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url')
const ORIGINAL = {
  id: 'orig-1',
  threadId: 'thread-9',
  payload: {
    mimeType: 'multipart/mixed',
    headers: [
      { name: 'From', value: 'Alice <alice@example.com>' },
      { name: 'To', value: 'me@example.com, "Bob, B." <bob@example.com>' },
      { name: 'Cc', value: 'carol@example.com, ME@example.com' },
      { name: 'Subject', value: 'Budget' },
      { name: 'Date', value: 'Tue, 8 Dec 2026 10:00:00 +0000' },
      { name: 'Message-ID', value: '<orig-1@mail.example.com>' },
      { name: 'References', value: '<root@mail.example.com>' }
    ],
    parts: [
      { mimeType: 'text/plain', body: { data: b64('Numbers attached.') } },
      { mimeType: 'application/pdf', filename: 'budget.pdf', body: { attachmentId: 'att-1', size: 7 } }
    ]
  }
}

let fake
const start = async () => {
  await fake?.close()
  fake = await startFakeGoogle({ messages: { 'orig-1': ORIGINAL } })
  return createGmailServer({ env: { GMAIL_ACCOUNTS: ACCOUNTS }, ...fake.urls, boundary: () => 'BOUNDARY' })
}
after(async () => {
  await fake?.close()
})

const lastSent = () => {
  const sent = fake.state.sent.at(-1)
  return { ...sent, mime: Buffer.from(sent.raw, 'base64url').toString('utf8') }
}
const headerOf = (mime, name) => mime.split('\r\n\r\n')[0].split('\r\n').find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`))?.slice(name.length + 1).trim()
const decodeParts = (mime) =>
  [...mime.matchAll(/Content-Transfer-Encoding: base64\r\n(?:[^\r\n]+\r\n)*\r\n([A-Za-z0-9+/=\r\n]+?)(?:\r\n--|$)/g)].map((m) => Buffer.from(m[1].replace(/\r\n/g, ''), 'base64').toString('utf8'))

test('buildMime makes a correct plain-text message', () => {
  const mime = buildMime({ to: ['a@example.com', 'b@example.com'], cc: 'c@example.com', subject: 'Héllo\r\nBcc: evil@example.com', text: 'Hi there' })
  assert.equal(
    mime,
    [
      'To: a@example.com, b@example.com',
      'Cc: c@example.com',
      `Subject: ${encodeHeader('Héllo Bcc: evil@example.com')}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('Hi there').toString('base64')
    ].join('\r\n')
  )
  assert.match(encodeHeader('Héllo'), /^=\?UTF-8\?B\?/)
})

test('buildMime wraps long bodies and nests alternative inside mixed for attachments', () => {
  const mime = buildMime({
    to: 'a@example.com',
    subject: 'Report',
    text: 'x'.repeat(200),
    html: '<p>Report</p>',
    attachments: [{ content: Buffer.from('PDF').toString('base64'), filename: 'r.pdf', mimeType: 'application/pdf' }],
    boundary: (() => {
      let n = 0
      return () => `B${++n}`
    })()
  })
  assert.match(mime, /Content-Type: multipart\/mixed; boundary="B2"/)
  assert.match(mime, /--B2\r\nContent-Type: multipart\/alternative; boundary="B1"/)
  assert.match(mime, /Content-Disposition: attachment; filename="r.pdf"/)
  assert.ok(mime.split('\r\n').every((line) => line.length <= 998))
  assert.ok(mime.split('\r\n').filter((l) => /^[A-Za-z0-9+/=]+$/.test(l)).every((l) => l.length <= 76))
  assert.deepEqual(decodeParts(mime), ['x'.repeat(200), '<p>Report</p>', 'PDF'])
})

test('splitAddresses keeps quoted commas', () => {
  assert.deepEqual(splitAddresses('a@example.com, "Bob, B." <bob@example.com>,c@example.com'), ['a@example.com', '"Bob, B." <bob@example.com>', 'c@example.com'])
})

test('send_message sends a new message from the chosen account', async () => {
  const gmail = await start()
  const result = await gmail.callTool('send_message', { account: 'work@example.com', to: ['bob@example.com'], subject: 'Lunch', body: 'Noon?' })
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(result.structuredContent.account, 'work@example.com')
  assert.equal(result.structuredContent.id, 'sent-1')
  assert.match(result.structuredContent.viewUrl, /authuser=work%40example\.com/)
  const sent = lastSent()
  assert.equal(sent.path, '/messages/send')
  assert.match(sent.auth, /^Bearer at-rt-work-/)
  assert.equal(sent.threadId, undefined)
  assert.equal(headerOf(sent.mime, 'To'), 'bob@example.com')
  assert.equal(headerOf(sent.mime, 'Subject'), 'Lunch')
  assert.deepEqual(decodeParts(sent.mime), ['Noon?'])
})

test('send_message needs a recipient, and sends drafts by id', async () => {
  const gmail = await start()
  assert.match((await gmail.callTool('send_message', { subject: 'x', body: 'y' })).content[0].text, /at least one recipient/)
  const draft = await gmail.callTool('send_message', { draftId: 'd-1' })
  assert.equal(draft.structuredContent.account, 'me@example.com')
  const sent = fake.state.sent.at(-1)
  assert.deepEqual({ path: sent.path, id: sent.id }, { path: '/drafts/send', id: 'd-1' })
})

test('send_message in a thread replies to its last message', async () => {
  const gmail = await start()
  fake.state.messages['m-last'] = ORIGINAL
  await gmail.callTool('send_message', { to: ['alice@example.com'], body: 'Following up', replyThreadId: 'thread-9' })
  const sent = lastSent()
  assert.equal(sent.threadId, 'thread-9')
  assert.equal(headerOf(sent.mime, 'Subject'), 'Re: Budget')
  assert.equal(headerOf(sent.mime, 'In-Reply-To'), '<orig-1@mail.example.com>')
})

test('reply threads correctly and reply-all leaves out your own address', async () => {
  const gmail = await start()
  const one = await gmail.callTool('reply', { messageId: 'orig-1', body: 'Thanks!' })
  assert.ok(!one.isError, one.content[0].text)
  let sent = lastSent()
  assert.equal(sent.threadId, 'thread-9')
  assert.equal(headerOf(sent.mime, 'To'), 'Alice <alice@example.com>')
  assert.equal(headerOf(sent.mime, 'Cc'), undefined)
  assert.equal(headerOf(sent.mime, 'Subject'), 'Re: Budget')
  assert.equal(headerOf(sent.mime, 'In-Reply-To'), '<orig-1@mail.example.com>')
  assert.equal(headerOf(sent.mime, 'References'), '<root@mail.example.com> <orig-1@mail.example.com>')

  await gmail.callTool('reply', { messageId: 'orig-1', body: 'Thanks all', replyAll: true, includeSignature: true })
  sent = lastSent()
  assert.equal(headerOf(sent.mime, 'Cc'), '"Bob, B." <bob@example.com>, carol@example.com')
  assert.deepEqual(decodeParts(sent.mime), ['Thanks all\n\n-- \nMe'])

  assert.match((await gmail.callTool('reply', { messageId: 'orig-1' })).content[0].text, /Write the reply/)
})

test('forward quotes the original and carries its attachments', async () => {
  const gmail = await start()
  const result = await gmail.callTool('forward', { messageId: 'orig-1', to: ['dan@example.com'], forwardText: 'FYI' })
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(result.structuredContent.originalMessageId, 'orig-1')
  const sent = lastSent()
  assert.equal(sent.threadId, undefined)
  assert.equal(headerOf(sent.mime, 'Subject'), 'Fwd: Budget')
  assert.match(sent.mime, /filename="budget.pdf"/)
  const [text, pdf] = decodeParts(sent.mime)
  assert.match(text, /^FYI\n\n---------- Forwarded message ---------\nFrom: Alice <alice@example.com>\n/)
  assert.match(text, /Numbers attached\.$/)
  assert.equal(pdf, 'PDFDATA')
  assert.match((await gmail.callTool('forward', { messageId: 'orig-1' })).content[0].text, /at least one recipient/)
})

test('a Gmail REST failure is explained with the account', async () => {
  const gmail = await start()
  fake.state.restFailures['/messages/send'] = {
    status: 403,
    body: { error: { code: 403, message: 'Gmail API has not been used in project 7 before or it is disabled.', status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }
  }
  const text = (await gmail.callTool('send_message', { to: ['a@example.com'], body: 'x' })).content[0].text
  assert.match(text, /The Gmail API is turned off/)
  assert.match(text, /me@example\.com/)
})
