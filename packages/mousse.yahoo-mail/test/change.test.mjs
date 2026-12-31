import assert from 'node:assert/strict'
import { test } from 'node:test'
import { message } from './fake-yahoo.mjs'
import { EMAIL, headerOf, setup } from './helpers.mjs'

function conversation(store) {
  const a = store.add(message({ subject: 'Shop', messageId: '<1@x>' }), { date: '2026-12-08T10:00:00Z' })
  const mine = store.add(message({ from: EMAIL, subject: 'Re: Shop', messageId: '<2@x>', inReplyTo: '<1@x>' }), { folder: 'Sent', flags: ['\\Seen'], date: '2026-12-08T11:00:00Z' })
  const b = store.add(message({ subject: 'Re: Shop', messageId: '<3@x>', inReplyTo: '<2@x>' }), { folder: 'Work', date: '2026-12-08T10:30:00Z' })
  return { a, mine, b, threadId: String(a.thread) }
}

test('moving a thread takes what came in and leaves your own messages in Sent; ids still work', async (t) => {
  const { store, call } = await setup(t)
  const { a, mine, b, threadId } = conversation(store)
  const moved = await call('move_thread', { threadId, folder: 'archive' })
  assert.deepEqual([a.folder, mine.folder, b.folder], ['Archive', 'Sent', 'Archive'])
  assert.equal(moved.messagesMoved, 2)
  assert.equal(moved.folder, 'Archive')
  assert.match(moved.note, /stay in Sent/)
  const before = store.commands.length
  assert.equal((await call('get_message', { messageId: a.id })).folder, 'Archive')
  assert.ok(!store.commands.slice(before).some((c) => c[0] === 'SEARCH'), 'the new place was known')
})

test('trash, untrash, spam and not spam', async (t) => {
  const { store, call, refused } = await setup(t)
  const { a, mine, threadId } = conversation(store)
  await call('trash_thread', { threadId })
  assert.deepEqual([a.folder, mine.folder], ['Trash', 'Sent'])
  await call('untrash_thread', { threadId })
  assert.equal(a.folder, 'Inbox')
  assert.match(await refused('untrash_thread', { threadId }), /wasn't found in Trash/)
  await call('mark_thread_spam', { threadId })
  assert.equal(a.folder, 'Bulk')
  await call('unmark_thread_spam', { threadId })
  assert.equal(a.folder, 'Inbox')
  await call('trash_message', { messageId: a.id })
  assert.equal(a.folder, 'Trash')
  await call('untrash_message', { messageId: a.id })
  await call('mark_message_spam', { messageId: a.id })
  assert.equal(a.folder, 'Bulk')
  assert.equal((await call('unmark_message_spam', { messageId: a.id })).folder, 'INBOX')
  assert.equal(a.folder, 'Inbox')
})

test('mail is not moved to Sent or Drafts, and a draft is not moved', async (t) => {
  const { store, refused } = await setup(t)
  const { a } = conversation(store)
  const draft = store.add(message({}), { folder: 'Draft' })
  assert.match(await refused('move_message', { messageId: a.id, folder: 'sent' }), /can't be moved to Sent/)
  assert.match(await refused('trash_message', { messageId: draft.id }), /That's a draft/)
  assert.equal(draft.folder, 'Draft')
})

test('changing a message that is gone is an error, not the success Yahoo reports', async (t) => {
  const { store, call, refused } = await setup(t)
  const { a } = conversation(store)
  await call('search_threads')
  store.messages = store.messages.filter((m) => m !== a)
  assert.match(await refused('trash_message', { messageId: a.id }), /wasn't found/)
  assert.match(await refused('mark_message', { messageId: a.id, unread: false }), /wasn't found/)
})

test('read, unread and stars', async (t) => {
  const { store, call, refused } = await setup(t)
  const { a, mine, b, threadId } = conversation(store)
  await call('mark_thread', { threadId, unread: false, starred: true })
  assert.ok([a, mine, b].every((m) => m.flags.has('\\Seen')))
  assert.deepEqual([a, mine, b].map((m) => m.flags.has('\\Flagged')), [false, false, true]) // the newest received one
  await call('mark_thread', { threadId, unread: true, starred: false })
  assert.deepEqual([a, mine, b].map((m) => m.flags.has('\\Seen')), [true, true, false])
  assert.ok([a, mine, b].every((m) => !m.flags.has('\\Flagged')))
  assert.deepEqual(await call('mark_message', { messageId: a.id, starred: true }), { messageId: a.id, starred: true, account: EMAIL })
  assert.ok(a.flags.has('\\Flagged'))
  assert.match(await refused('mark_message', { messageId: a.id }), /Pass unread or starred/)
})

test('folders: make, use at once, rename; Yahoo\'s own are left alone', async (t) => {
  const { store, call, refused } = await setup(t)
  const { a } = conversation(store)
  await call('create_folder', { name: 'Bills' })
  await call('move_message', { messageId: a.id, folder: 'bills' })
  assert.equal(a.folder, 'Bills')
  assert.deepEqual(await call('rename_folder', { folder: 'Bills', name: 'Café' + ' 2' }), { name: 'Café 2', was: 'Bills', account: EMAIL })
  assert.equal(a.folder, 'Café 2')
  assert.match(await refused('create_folder', { name: 'work' }), /already is a folder/)
  assert.match(await refused('create_folder', { name: 'Spam' }), /Yahoo's own folders/)
  assert.match(await refused('rename_folder', { folder: 'trash', name: 'Bin 2' }), /can't be renamed/)
})

test('a draft: new, as a reply, listed, read, changed with its attachment kept, and deleted', async (t) => {
  const { store, call, refused } = await setup(t)
  const { a } = conversation(store)
  const saved = await call('create_draft', { to: ['Asha <asha@example.com>'], bcc: ['b@example.com'], replyToMessageId: a.id, body: 'Thursday works. ✓', attachments: [{ content: Buffer.from('DATA').toString('base64'), filename: 'map.pdf', mimeType: 'application/pdf' }] })
  const m = store.in('Draft')[0]
  assert.equal(saved.id, m.id)
  assert.equal(saved.subject, 'Re: Shop')
  assert.equal(headerOf(m.raw, 'In-Reply-To'), '<1@x>')
  assert.ok(m.flags.has('\\Draft') && headerOf(m.raw, 'Date') && headerOf(m.raw, 'Message-ID').endsWith('@yahoo.com>'))
  assert.deepEqual((await call('list_drafts')).drafts.map((d) => d.id), [m.id])
  assert.equal((await call('get_draft', { draftId: m.id })).text, 'Thursday works. ✓')

  const changed = await call('update_draft', { draftId: m.id, subject: 'New' })
  assert.notEqual(changed.id, m.id)
  assert.equal(store.in('Draft').length, 1)
  const read = await call('get_draft', { draftId: changed.id })
  assert.deepEqual([read.subject, read.text, read.to[0].email, read.bcc[0].email, read.attachments[0].filename], ['New', 'Thursday works. ✓', 'asha@example.com', 'b@example.com', 'map.pdf'])
  assert.equal(headerOf(store.in('Draft')[0].raw, 'In-Reply-To'), '<1@x>')

  assert.match(await refused('get_draft', { draftId: a.id }), /wasn't found/)
  assert.match(await refused('delete_draft', { draftId: a.id }), /wasn't found/)
  assert.ok(store.messages.includes(a))
  await call('delete_draft', { draftId: changed.id })
  assert.equal(store.in('Draft').length, 0)
})

test('drafts page and search', async (t) => {
  const { store, call, refused } = await setup(t)
  for (let i = 0; i < 5; i++) store.add(message({ subject: `d${i}` }), { folder: 'Draft' })
  const first = await call('list_drafts', { pageSize: 3 })
  const second = await call('list_drafts', { pageSize: 3, pageToken: first.nextPageToken })
  assert.deepEqual([...first.drafts, ...second.drafts].map((d) => d.subject), ['d4', 'd3', 'd2', 'd1', 'd0'])
  assert.equal(second.nextPageToken, undefined)
  assert.deepEqual((await call('list_drafts', { query: 'subject:d2' })).drafts.map((d) => d.subject), ['d2'])
  assert.match(await refused('list_drafts', { query: 'in:inbox' }), /looks only in Drafts/)
})

test('a bad address or too many megabytes is refused before anything is saved', async (t) => {
  const { store, refused } = await setup(t)
  assert.match(await refused('create_draft', { to: ['asha'] }), /"asha" in to isn't an email address/)
  assert.match(await refused('create_draft', { to: ['a@b.com'], attachments: [{ content: Buffer.alloc(26 * 1024 * 1024).toString('base64') }] }), /more than 25 MB/)
  assert.equal(store.in('Draft').length, 0)
})
