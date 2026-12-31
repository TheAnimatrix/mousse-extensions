import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseQuery } from '../lib/query.mjs'
import { NOW } from './helpers.mjs'

const parse = (query) => parseQuery(query, { email: 'me@yahoo.com', now: NOW })
const keys = (query) => parse(query).keys.map((k) => (typeof k === 'string' ? k : `{${k.literal}}`)).join(' ')

for (const [query, want] of [
  ['', ''],
  ['invoice', 'TEXT "invoice"'],
  ['from:asha subject:"Q3 budget"', 'FROM "asha" SUBJECT "Q3 budget"'],
  ['from:me', 'FROM "me@yahoo.com"'],
  ['is:unread is:starred is:unanswered', 'UNSEEN FLAGGED UNANSWERED'],
  ['-is:unread', 'SEEN'],
  ['-from:news', 'NOT FROM "news"'],
  ['after:2026/12/01 before:2026-12-31', 'SINCE 1-Dec-2026 BEFORE 31-Dec-2026'],
  ['-after:2026/12/01', 'BEFORE 1-Dec-2026'],
  ['newer_than:2d', 'SINCE 29-Dec-2026'],
  ['older_than:1m', 'BEFORE 30-Nov-2026'],
  ['newer_than:1y', 'SINCE 31-Dec-2025'],
  ['larger:5M smaller:10k', 'LARGER 5242880 SMALLER 10240'],
  ['a OR b OR c', 'OR TEXT "a" OR TEXT "b" TEXT "c"'],
  ['from:asha (invoice OR bill)', 'FROM "asha" OR TEXT "invoice" TEXT "bill"'],
  ['from:(asha OR ravi)', 'OR FROM "asha" FROM "ravi"'],
  ['{from:a from:b}', 'OR FROM "a" FROM "b"'],
  ['-(a OR b)', 'NOT TEXT "a" NOT TEXT "b"'],
  ['-(a b)', 'OR NOT TEXT "a" NOT TEXT "b"'],
  ['(a b) OR c', 'OR TEXT "a" TEXT "c" OR TEXT "b" TEXT "c"'],
  ['well-known a@b.com', 'TEXT "well-known" TEXT "a@b.com"'],
  ['https://example.com/x', 'TEXT "https://example.com/x"'],
  ['"say \\"', 'TEXT "say \\\\"'],
  ['rfc822msgid:x@y', 'HEADER Message-ID "<x@y>"'],
  ['subject:Café', 'CHARSET UTF-8 SUBJECT {Café}']
]) {
  test(`search "${query}"`, () => assert.equal(keys(query), want))
}

test('folders and attachments are taken out of the IMAP search', () => {
  assert.deepEqual(parse('(in:inbox OR in:"My folder") is:unread').folders, ['inbox', 'My folder'])
  assert.equal(parse('in:inbox is:unread').unreadOnly, true)
  assert.deepEqual(parse('-in:sent').notFolders, ['sent'])
  assert.deepEqual(parse('has:attachment -filename:pdf').files, [{ name: '', not: false }, { name: 'pdf', not: true }])
})

for (const [query, want] of [
  ['category:promotions', /can't search for category:promotions.*What works: from:/],
  ['after:01/02/2026', /needs a date like after:2026\/12\/31/],
  ['after:2026/02/31', /needs a date/],
  ['newer_than:soon', /needs a length of time/],
  ['in:inbox OR from:asha', /in: can only be combined/],
  ['in:inbox in:sent', /one folder only/],
  ['has:attachment OR from:asha', /can't be part of an OR/],
  ['(a', /without its \)/],
  ['a)', /too many/],
  ['a OR', /empty/],
  ['from:', /needs something after it/]
]) {
  test(`search "${query}" is refused in plain words`, () => assert.throws(() => parse(query), want))
}
