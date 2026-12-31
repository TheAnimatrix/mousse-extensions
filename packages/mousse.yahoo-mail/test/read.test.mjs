import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MailStore, message, withFile } from './fake-yahoo.mjs'
import { EMAIL, setup } from './helpers.mjs'

const subjects = (result) => result.threads.map((t) => t.messages[0].subject)

test('a search groups matches of all folders into threads, newest first, and leaves out Drafts, Spam and Trash', async (t) => {
  const { store, call } = await setup(t)
  const first = store.add(message({ subject: 'Shop', body: 'Is Thursday at 3\nstill fine?', messageId: '<1@x>' }), { date: '2026-12-08T10:00:00Z' })
  store.add(message({ from: EMAIL, to: 'asha@example.com', subject: 'Re: Shop', messageId: '<2@x>', inReplyTo: '<1@x>' }), { folder: 'Sent', flags: ['\\Seen'], date: '2026-12-08T11:00:00Z' })
  store.add(message({ subject: 'Filed' }), { folder: 'Work', date: '2026-12-09T10:00:00Z' })
  for (const folder of ['Draft', 'Bulk', 'Trash']) store.add(message({ subject: folder }), { folder })
  const result = await call('search_threads')
  assert.equal(result.account, EMAIL)
  assert.deepEqual(result.threads.map((x) => [x.id, x.matches]), [[String(store.messages[2].thread), 1], [String(first.thread), 2]])
  const [reply, original] = result.threads[1].messages
  assert.equal(reply.folder, 'Sent')
  assert.deepEqual(original, {
    id: first.id,
    threadId: String(first.thread),
    folder: 'INBOX',
    date: '2026-12-08T10:00:00Z',
    from: { email: 'asha@example.com', name: 'Asha Rao' },
    to: [{ email: EMAIL }],
    subject: 'Shop',
    unread: true,
    starred: false,
    answered: false,
    preview: 'Is Thursday at 3 still fine?'
  })
  assert.equal(result.nextPageToken, undefined)
  assert.equal(result.notSearched, undefined)
})

test('search by folder: system names, own folders in any case, accents, anywhere, and leaving one out', async (t) => {
  const { store, call, refused } = await setup(t)
  for (const folder of ['Inbox', 'Sent', 'Archive', 'Work', 'Café', 'Draft', 'Bulk', 'Trash']) store.add(message({ subject: folder }), { folder })
  const found = async (query) => subjects(await call('search_threads', { query })).sort()
  assert.deepEqual(await found('in:spam'), ['Bulk'])
  assert.deepEqual(await found('in:work'), ['Work'])
  assert.deepEqual(await found('in:Café'), ['Café'])
  assert.deepEqual(await found('in:inbox OR in:trash'), ['Inbox', 'Trash'])
  assert.equal((await found('in:anywhere')).length, 8)
  assert.deepEqual(await found('-in:sent -in:work'), ['Archive', 'Café', 'Inbox'])
  assert.match(await refused('search_threads', { query: 'in:nowhere' }), /no folder "nowhere".*Folders: INBOX, Sent, Archive, Work, Café, Drafts, Spam, Trash/)
})

test('search by flags, sender, dates and non-English words', async (t) => {
  const { store, call } = await setup(t)
  store.add(message({ subject: 'Old', from: 'Ravi <ravi@example.com>' }), { date: '2026-11-01T10:00:00Z', flags: ['\\Seen'] })
  store.add(message({ subject: 'Star', from: 'Ravi <ravi@example.com>' }), { date: '2026-12-30T10:00:00Z', flags: ['\\Seen', '\\Flagged'] })
  store.add(message({ subject: 'नमस्ते' }), { date: '2026-12-30T11:00:00Z' })
  const found = async (query) => subjects(await call('search_threads', { query }))
  assert.deepEqual(await found('from:ravi newer_than:7d'), ['Star'])
  assert.deepEqual(await found('older_than:1m'), ['Old'])
  assert.deepEqual(await found('is:starred OR नमस्ते'), ['नमस्ते', 'Star'])
  assert.deepEqual(await found('is:unread'), ['नमस्ते'])
  // Folders without unread mail are not opened for is:unread.
  assert.equal(store.commands.filter((c) => c[0] === 'SELECT' && c[1] === 'Work').length, 0)
})

test('attachments: found by has: and filename:, listed with type and size, without downloading them', async (t) => {
  const { store, call } = await setup(t)
  store.add(withFile({ subject: 'Bill', filename: 'Invoice 12.pdf', file: 'x'.repeat(5000), text: 'Rs 4,200 due' }))
  store.add(message({ subject: 'Plain' }))
  const result = await call('search_threads', { query: 'has:attachment' })
  assert.deepEqual(subjects(result), ['Bill'])
  const [{ attachments, preview }] = result.threads[0].messages
  assert.equal(preview, 'Rs 4,200 due')
  assert.equal(attachments.length, 1)
  assert.deepEqual([attachments[0].filename, attachments[0].mimeType], ['Invoice 12.pdf', 'application/pdf'])
  assert.ok(Math.abs(attachments[0].size - 5000) < 100)
  assert.deepEqual(subjects(await call('search_threads', { query: 'filename:invoice' })), ['Bill'])
  assert.deepEqual(subjects(await call('search_threads', { query: '-has:attachment' })), ['Plain'])
})

test('a big message is read only as far as its text, and still lists its attachment', async (t) => {
  const { store, call } = await setup(t)
  const m = store.add(withFile({ subject: 'Big', file: 'x'.repeat(900_000), text: 'Short text' }))
  const result = await call('get_message', { messageId: m.id })
  assert.equal(result.text, 'Short text')
  assert.equal(result.textCut, undefined)
  assert.ok(result.attachments[0].size > 800_000)
  assert.ok(store.commands.some((c) => c[0] === 'FETCH' && c[2].includes('BODY.PEEK[]<0.524288>')))
  const long = store.add(message({ body: 'word '.repeat(150_000) }))
  assert.equal((await call('get_message', { messageId: long.id })).textCut, true)
})

for (const [name, count, cap] of [['several folders', 45, 1000], ["Yahoo's silent cap on matches", 45, 7]]) {
  test(`paging through ${name} gives every thread once, in order`, async (t) => {
    const { store, call } = await setup(t, { stores: [new MailStore({ cap })] })
    const folders = ['Inbox', 'Sent', 'Work']
    // Two hours apart, so several share a day; UIDs don't follow the dates.
    for (let i = 0; i < count; i++) store.add(message({ subject: `n${(i * 7) % count}` }), { folder: folders[i % 3], date: new Date(Date.UTC(2026, 10, 1) + ((i * 7) % count) * 7_200_000 * 3) })
    const seen = []
    let pageToken
    let pages = 0
    do {
      const result = await call('search_threads', { query: 'is:unread', pageSize: 4, pageToken })
      seen.push(...subjects(result))
      pageToken = result.nextPageToken
      assert.ok(++pages < 60, 'paging never ends')
    } while (pageToken)
    assert.deepEqual(seen, Array.from({ length: count }, (_, i) => `n${count - 1 - i}`))
  })
}

test('a page token of something else is refused', async (t) => {
  const { refused } = await setup(t)
  assert.match(await refused('search_threads', { pageToken: 'nope' }), /Start again without it/)
})

test('a thread is read across folders, oldest first, and reading leaves it unread', async (t) => {
  const { store, call } = await setup(t)
  const first = store.add(message({ subject: 'Shop', body: 'One', messageId: '<1@x>' }), { folder: 'Work', date: '2026-12-08T10:00:00Z' })
  store.add(message({ from: EMAIL, subject: 'Re: Shop', body: 'Two', messageId: '<2@x>', inReplyTo: '<1@x>' }), { folder: 'Sent', date: '2026-12-08T11:00:00Z' })
  store.add(message({ subject: 'Re: Shop', body: 'Binned', inReplyTo: '<1@x>' }), { folder: 'Trash' })
  const thread = await call('get_thread', { threadId: String(first.thread) })
  assert.equal(thread.messageCount, 2)
  assert.deepEqual(thread.messages.map((m) => [m.folder, m.text.trim()]), [['Work', 'One'], ['Sent', 'Two']])
  assert.ok(store.messages.every((m) => !m.flags.has('\\Seen')))
  const short = await call('get_thread', { threadId: String(first.thread), messageFormat: 'METADATA_ONLY' })
  assert.equal(short.messages[0].text, undefined)
  assert.equal(short.messages[0].preview, 'One')
})

test('a thread that is only in Trash is still found; an unknown one says so', async (t) => {
  const { store, call, refused } = await setup(t)
  const m = store.add(message({ subject: 'Gone' }), { folder: 'Trash' })
  assert.equal((await call('get_thread', { threadId: String(m.thread) })).messages[0].folder, 'Trash')
  assert.match(await refused('get_thread', { threadId: '999999' }), /wasn't found in this account/)
  assert.match(await refused('get_thread', { threadId: 'x OR 1' }), /isn't a Yahoo thread id/)
})

test('a message without a thread id from Yahoo is its own thread', async (t) => {
  const { store, call } = await setup(t)
  const m = store.add(message({ subject: 'Alone', body: 'Text' }), { thread: null })
  const { threads } = await call('search_threads')
  assert.equal(threads[0].id, `m-${m.id}`)
  assert.equal((await call('get_thread', { threadId: threads[0].id })).messages[0].text.trim(), 'Text')
  await call('trash_thread', { threadId: threads[0].id })
  assert.equal(m.folder, 'Trash')
})

test('a message id works from any folder, after a move made elsewhere, and after a restart', async (t) => {
  const { store, call, refused } = await setup(t)
  const m = store.add(message({ subject: 'Moves', body: 'Here' }))
  await call('search_threads')
  Object.assign(m, { folder: 'Work', uid: store.nextUid++ })
  assert.equal((await call('get_message', { messageId: m.id })).folder, 'Work')
  assert.match(await refused('get_message', { messageId: 'AAAAAAAAAAAA' }), /was deleted, or the id belongs to another account/)
  assert.match(await refused('get_message', { messageId: '12' }), /isn't a Yahoo message id/)
  // Never the lone EMAILID search, which answers from any folder.
  assert.ok(store.commands.filter((c) => c[0] === 'SEARCH' && c.includes('EMAILID')).every((c) => c[1] === 'ALL'))
})

test('HTML mail reads as text; FULL_CONTENT adds the HTML; a preview never shows styles', async (t) => {
  const { store, call } = await setup(t)
  const html = `<html><head><title>T</title><style>${'p{color:red}'.repeat(500)}</style></head><body><p>Hi &amp; welcome</p></body></html>`
  const m = store.add(message({ type: 'text/html; charset=utf-8', body: html }))
  assert.equal((await call('search_threads')).threads[0].messages[0].preview, undefined)
  const plain = await call('get_message', { messageId: m.id })
  assert.equal(plain.text, 'Hi & welcome')
  assert.equal(plain.html, undefined)
  assert.match((await call('get_message', { messageId: m.id, messageFormat: 'FULL_CONTENT' })).html, /<p>Hi/)
})

test('many folders are read on a few connections; one that fails is named, not hidden', async (t) => {
  const store = new MailStore()
  for (let i = 0; i < 12; i++) store.folders.push(`F${i}`)
  const { call, imap } = await setup(t, { stores: [store], imap: { failFolder: 'F3' } })
  for (let i = 0; i < 12; i++) store.add(message({ subject: `s${i}` }), { folder: `F${i}` })
  const result = await call('search_threads', { pageSize: 50 })
  assert.equal(result.threads.length, 11)
  assert.deepEqual(result.notSearched, ['F3'])
  assert.match(result.note, /not searched.*SELECT failed/)
  assert.ok(imap.mostOpen > 1 && imap.mostOpen <= 3, `${imap.mostOpen} connections`)
})

test('a helper connection that drops loses nothing', async (t) => {
  const store = new MailStore()
  for (let i = 0; i < 8; i++) store.folders.push(`F${i}`)
  let dropped = false
  const { call } = await setup(t, { stores: [store], imap: { failFetch: (folder) => folder === 'F1' && !dropped && (dropped = true) } })
  for (let i = 0; i < 8; i++) store.add(message({ subject: `s${i}` }), { folder: `F${i}` })
  const result = await call('search_threads', { pageSize: 50 }).catch((err) => err)
  // Which connection gets F1 is a race: the main one dropping is an error in plain words, a helper's is made up for.
  if (result instanceof Error) assert.match(result.message, /Couldn't reach Yahoo's mail server/)
  else assert.equal(result.threads.length, 8)
  assert.equal((await call('search_threads', { pageSize: 50 })).threads.length, 8)
})

test('running out of time names the folders left out', async (t) => {
  const { store, call } = await setup(t, { scanMs: -1 })
  store.add(message({}), { folder: 'Work' })
  const result = await call('search_threads')
  assert.ok(result.notSearched.includes('Work'))
  assert.match(result.note, /Yahoo was slow.*in:"folder name"/)
})

test("searching Spam by words says that Yahoo can't", async (t) => {
  const { store, call } = await setup(t)
  store.add(message({ subject: 'Prize', from: 'x@spam.example' }), { folder: 'Bulk' })
  const byWord = await call('search_threads', { query: 'in:spam prize' })
  assert.equal(byWord.threads.length, 0)
  assert.match(byWord.note, /doesn't index Spam/)
  assert.equal((await call('search_threads', { query: 'in:spam from:spam.example' })).threads.length, 1)
})

test('list_folders gives counts; a server without folder marks still works by name', async (t) => {
  for (const plainList of [false, true]) {
    const { store, call } = await setup(t, { imap: { plainList } })
    store.add(message({}))
    const { folders } = await call('list_folders')
    assert.deepEqual(folders.map((f) => f.name), ['INBOX', 'Sent', 'Archive', 'Work', 'Café', 'Drafts', 'Spam', 'Trash'])
    assert.deepEqual(folders[0], plainList ? { name: 'INBOX', type: 'system' } : { name: 'INBOX', type: 'system', messages: 1, unread: 1 })
    assert.equal(folders[3].type, 'user')
    assert.equal((await call('search_threads')).threads.length, 1)
  }
})
