// Yahoo Mail over IMAP (imap.mail.yahoo.com:993) and SMTP (smtp.mail.yahoo.com:465).
//
// What Yahoo's server does that shapes this file:
// - EMAILID and THREADID (RFC 8474) name a message and a thread in every folder and never change, so they are the ids
//   the tools give out. They have to be looked up folder by folder; `places` remembers where a message was.
// - A lone "UID SEARCH EMAILID x" answers from any folder, so ALL goes before it.
// - A search gives at most the 1,000 newest matches with a plain OK.
// - STORE and MOVE on a UID that is gone report success, so a message is always looked up first.
// - \Deleted removes a message at once.
// - Spam isn't indexed: searching it by subject or words finds nothing.
// - Yahoo files a sent message in Sent itself, seconds later.
import { randomBytes } from 'node:crypto'
import { addressesOf, header, peopleOf, reSubject, recipients } from './addresses.mjs'
import { sameEmail } from './accounts.mjs'
import { badInput, explainMailError, notFound } from './errors.mjs'
import { encodeMailbox, quote } from './imap.mjs'
import { attachmentBytes, buildMime, escapeHtml, htmlToText } from './mime.mjs'
import { bodiesOf, parseMessage } from './mime-parse.mjs'
import { imapDate, parseQuery } from './query.mjs'
import { SessionPool } from './session.mjs'
import { sendMail } from './smtp.mjs'
import { attachmentsOf } from './structure.mjs'

export const SMTP = { host: 'smtp.mail.yahoo.com', port: 465, secure: true }
const DAY = 86_400_000
const MAX_BYTES = 25 * 1024 * 1024
/** Stop opening more folders after this long, and say which were left out. */
const SCAN_MS = 40_000
const SEARCH_CAP = 1000
/** The start of a message that is read for its text; attachments are listed from BODYSTRUCTURE instead of downloaded. */
const TEXT_BYTES = 512 * 1024
const MAX_TEXT = 100_000
const THREAD_BODIES = 25

const HEADER_FIELDS = 'FROM TO CC BCC REPLY-TO SUBJECT DATE MESSAGE-ID REFERENCES IN-REPLY-TO CONTENT-TYPE CONTENT-TRANSFER-ENCODING'
const PLACE = '(UID EMAILID THREADID INTERNALDATE)'
const HEADERS = `UID EMAILID THREADID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (${HEADER_FIELDS})]`
const SUMMARY = `(${HEADERS})`
const PREVIEW = `(${HEADERS} BODY.PEEK[TEXT]<0.4096>)`
const TEXT = `(UID EMAILID THREADID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[]<0.${TEXT_BYTES}>)`
const WHOLE = '(UID EMAILID THREADID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[])'

const asString = (value) => (Buffer.isBuffer(value) ? value.toString('utf8') : value == null ? '' : String(value))
const list = (value) => (Array.isArray(value) ? value : value == null || value === '' ? [] : [value])
const objectId = (value) => asString(Array.isArray(value) ? value[0] : value)
const dateOf = (row) => Date.parse(asString(row.INTERNALDATE)) || 0
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const emailIdOf = (row) => objectId(row.EMAILID)
/** Yahoo may give no thread id; the message then is its own thread. */
const threadIdOf = (row) => objectId(row.THREADID) || `m-${emailIdOf(row)}`
const pageSizeOf = (args, fallback = 20) => Math.min(Math.max(Math.trunc(Number(args.pageSize)) || fallback, 1), 50)

const encodeToken = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
function decodeToken(token) {
  try {
    const value = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'))
    if (value && typeof value === 'object') return value
  } catch {
    // refused below
  }
  throw badInput("That pageToken isn't from this account's last result. Start again without it.")
}

const bodyOf = (row) => {
  const key = Object.keys(row).find((k) => k === 'BODY[]' || k.startsWith('BODY[HEADER'))
  return Buffer.from(key ? (row[key] ?? '') : '')
}

const ALIASES = { inbox: 'inbox', sent: 'sent', draft: 'drafts', drafts: 'drafts', archive: 'archive', spam: 'spam', junk: 'spam', bulk: 'spam', trash: 'trash', bin: 'trash', deleted: 'trash' }
const LABELS = { spam: 'Spam', drafts: 'Drafts', sent: 'Sent', trash: 'Trash', archive: 'Archive' }
/** What people see in Yahoo Mail: the spam folder is "Bulk" only over IMAP. */
const shownName = (folder) => LABELS[folder.role] ?? folder.name
const ORDER = ['inbox', 'sent', 'archive', undefined, 'drafts', 'spam', 'trash']
const inOrder = (folders) => folders.filter((f) => f.selectable && f.role !== 'all').sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role))
const EVERYDAY = (f) => !['drafts', 'spam', 'trash'].includes(f.role)

function folderNamed(folders, name) {
  const wanted = String(name ?? '').trim()
  const usable = inOrder(folders)
  const found =
    usable.find((f) => f.name === wanted) ??
    usable.find((f) => ALIASES[wanted.toLowerCase()] && f.role === ALIASES[wanted.toLowerCase()]) ??
    usable.find((f) => f.name.toLowerCase() === wanted.toLowerCase())
  if (!found) throw badInput(`There is no folder "${wanted}" in this account. Folders: ${usable.map(shownName).join(', ')}.`)
  return found
}

export class YahooMail {
  constructor({ imap, smtp = SMTP, idleMs, staleMs, timeoutMs, boundary, scanMs = SCAN_MS, sentLookupDelayMs = 1500, now = Date.now } = {}) {
    this.pool = new SessionPool({ imap, idleMs, staleMs, timeoutMs })
    this.smtp = smtp
    this.boundary = boundary
    this.scanMs = scanMs
    this.sentLookupDelayMs = sentLookupDelayMs
    this.now = now
  }

  check(account) {
    return this.pool.check(account)
  }

  close() {
    this.pool.close()
  }

  /** Runs one tool. Returns plain data; the caller adds `account`. */
  async call(account, name, args) {
    if (this.sends[name]) return this.sends[name].call(this, account, args)
    return this.pool.run(account, (box) => this.tools[name].call(this, box, args))
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Shapes
  // -------------------------------------------------------------------------------------------------------------------

  /** `view`: 'summary' (headers and a preview), 'text' or 'full' (adds HTML). */
  message(row, folder, view = 'summary') {
    const whole = row['BODY[]'] !== undefined
    const head = bodyOf(row)
    const parsed = parseMessage(whole ? head : Buffer.concat([head, Buffer.from(row['BODY[TEXT]'] ?? '')]))
    const flags = list(row.FLAGS).map((f) => asString(f).toLowerCase())
    const size = Number(row['RFC822.SIZE']) || 0
    const from = peopleOf(header(parsed, 'From'))[0]
    const out = {
      id: emailIdOf(row),
      threadId: threadIdOf(row),
      folder: shownName(folder),
      date: iso(dateOf(row)),
      from: from ?? { email: header(parsed, 'From') ?? '' },
      to: peopleOf(header(parsed, 'To'))
    }
    for (const field of ['Cc', 'Bcc']) {
      const people = peopleOf(header(parsed, field))
      if (people.length) out[field.toLowerCase()] = people
    }
    out.subject = header(parsed, 'Subject') ?? ''
    out.unread = !flags.includes('\\seen')
    out.starred = flags.includes('\\flagged')
    out.answered = flags.includes('\\answered')
    const { text, html, attachments: parsedFiles } = bodiesOf(parsed)
    const plain = text?.trim() ? text : html ? htmlToText(html) : (text ?? '')
    if (view === 'summary') {
      const preview = plain.replace(/\s+/g, ' ').trim().slice(0, 160)
      if (preview) out.preview = preview
    } else {
      out.text = plain.slice(0, MAX_TEXT)
      if (view === 'full' && html !== undefined) out.html = html.slice(0, MAX_TEXT * 2)
      const cutOff = size > TEXT_BYTES && whole && head.length < size && parsedFiles.length === 0
      if (plain.length > MAX_TEXT || cutOff) out.textCut = true
    }
    let files = []
    try {
      files = attachmentsOf(row.BODYSTRUCTURE)
    } catch {
      files = parsedFiles.map(({ filename, mimeType, size: bytes }) => ({ filename, mimeType, size: bytes }))
    }
    if (files.length) out.attachments = files
    return out
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Finding messages
  // -------------------------------------------------------------------------------------------------------------------

  /** Finds one message in whichever folder has it, and leaves that folder open. Returns { folder, uid }. */
  async locate(box, id, { only } = {}) {
    const wanted = String(id ?? '').trim()
    if (!/^[A-Za-z0-9_-]{8,255}$/.test(wanted) || /^m-/.test(wanted)) throw badInput(`"${wanted}" isn't a Yahoo message id. Use an id from a search or list result of the same account.`)
    const candidates = (all) => inOrder(all).filter((f) => !only || f.role === only)
    const place = box.placeOf(wanted)
    const known = place && candidates(await box.folders()).find((f) => f.raw === place.raw)
    if (known) {
      await box.session.select(known, { fresh: true })
      const [row] = await box.session.fetch([place.uid], '(UID EMAILID)')
      if (row && emailIdOf(row) === wanted) return { folder: known, uid: place.uid }
    }
    let found
    // Fresh counts: a folder that was empty a moment ago may be the one that has it now.
    const { skipped } = await box.scan(
      candidates(await box.folders({ fresh: true })).filter((f) => f.messages !== 0 || ['inbox', 'sent', 'drafts'].includes(f.role)),
      async (session, folder) => {
        await session.select(folder, { fresh: true })
        const uids = await session.search('ALL', 'EMAILID', wanted)
        if (uids.length) found ??= { folder, uid: uids.at(-1) }
      },
      { deadline: Date.now() + this.scanMs, stop: () => Boolean(found) }
    )
    if (!found) {
      const unseen = skipped.length ? ` Not looked in: ${skipped.map((s) => shownName(s.folder)).join(', ')}.` : ' It was deleted, or the id belongs to another account.'
      throw notFound(`Message ${wanted} wasn't found in this account.${unseen}`)
    }
    box.remember(wanted, found.folder, found.uid)
    await box.session.select(found.folder, { fresh: true })
    return found
  }

  async fetchMessage(box, id, items, options) {
    const { folder, uid } = await this.locate(box, id, options)
    const [row] = await box.session.fetch([uid], items)
    if (!row) throw notFound(`Message ${id} was just moved or deleted. Search again.`)
    return { folder, uid, row }
  }

  /**
   * Every message of a thread as [{ folder, rows }], without drafts. Spam and Trash are looked in only when the
   * thread is nowhere else, unless `roles` names the folders.
   */
  async locateThread(box, threadId, { roles } = {}) {
    const wanted = String(threadId ?? '').trim()
    if (/^m-/.test(wanted)) {
      const id = wanted.slice(2)
      const { folder, row } = await this.fetchMessage(box, id, PLACE)
      if (roles && !roles.includes(folder.role)) throw notFound(`Thread ${wanted} isn't in ${roles.map((r) => LABELS[r] ?? r).join(' or ')}.`)
      return { hits: [{ folder, rows: [row] }], skipped: [] }
    }
    if (!/^\d{1,20}$/.test(wanted)) throw badInput(`"${wanted}" isn't a Yahoo thread id. Use a threadId from a search result of the same account.`)
    const folders = inOrder(await box.folders({ fresh: true })).filter((f) => f.messages !== 0 || ['inbox', 'sent'].includes(f.role))
    const deadline = Date.now() + this.scanMs
    const look = async (chosen) => {
      const { results, skipped } = await box.scan(
        chosen,
        async (session, folder) => {
          await session.select(folder, { fresh: true })
          const uids = await session.search('ALL', 'THREADID', wanted)
          const rows = await session.fetch(uids, PLACE)
          for (const row of rows) box.remember(emailIdOf(row), folder, row.UID)
          return { folder, rows }
        },
        { deadline }
      )
      return { hits: results.filter((r) => r.rows.length), skipped }
    }
    const first = await look(folders.filter((f) => (roles ? roles.includes(f.role) : EVERYDAY(f))))
    if (first.hits.length) return first
    const second = roles ? { hits: [], skipped: [] } : await look(folders.filter((f) => ['spam', 'trash'].includes(f.role)))
    if (second.hits.length) return second
    const skipped = [...first.skipped, ...second.skipped]
    const where = roles ? ` in ${roles.map((r) => LABELS[r] ?? r).join(' or ')}` : ' in this account'
    throw notFound(`Thread ${wanted} wasn't found${where}.${skipped.length ? ` Not looked in: ${skipped.map((s) => shownName(s.folder)).join(', ')}.` : ''}`)
  }

  /** The folders a search looks in: the ones it names, or all but Drafts, Spam and Trash. */
  scope(folders, query) {
    const usable = inOrder(folders)
    let chosen = usable.filter(EVERYDAY)
    if (query.folders?.some((name) => /^(anywhere|all)$/i.test(name))) chosen = usable
    else if (query.folders) chosen = query.folders.map((name) => folderNamed(folders, name))
    const left = new Set(query.notFolders.map((name) => folderNamed(folders, name).raw))
    const out = [...new Set(chosen)].filter((f) => !left.has(f.raw))
    if (!out.length) throw badInput('This search leaves no folder to look in.')
    return out
  }

  /** Matches in one folder, newest first: enough rows for a page, and whether older ones were left out. */
  async matches(session, folder, query, { before, seen, want, deadline }) {
    await session.select(folder, { fresh: true })
    const keys = [...query.keys, ...(before === undefined ? [] : [`BEFORE ${imapDate(before + DAY)}`])]
    const uids = (await session.search(...(keys.length ? keys : ['ALL']))).reverse()
    const step = query.files.length ? 100 : 300
    const rows = []
    let oldest = Infinity
    let i = 0
    while (i < uids.length && rows.length < want && (i === 0 || Date.now() < deadline)) {
      const batch = uids.slice(i, i + step)
      i += batch.length
      for (const row of await session.fetch(batch, query.files.length ? '(UID EMAILID THREADID INTERNALDATE BODYSTRUCTURE)' : PLACE)) {
        const date = dateOf(row)
        if (before !== undefined && date > before) continue
        oldest = Math.min(oldest, date)
        if (seen.has(threadIdOf(row))) continue
        if (!hasFiles(row, query.files)) continue
        rows.push({ folder, uid: Number(row.UID), id: emailIdOf(row), threadId: threadIdOf(row), date })
      }
    }
    return { rows, found: uids.length, more: (i < uids.length || uids.length === SEARCH_CAP) && oldest !== Infinity, oldest }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Reading and changing mail
  // -------------------------------------------------------------------------------------------------------------------

  tools = {
    async search_threads(box, args) {
      const pageSize = pageSizeOf(args)
      const token = args.pageToken ? decodeToken(args.pageToken) : {}
      const query = parseQuery(args.query, { email: box.account.email, now: this.now() })
      const deadline = Date.now() + this.scanMs
      const scope = this.scope(await box.folders({ fresh: !args.pageToken }), query)
      const worth = scope.filter((f) => f.role === 'inbox' || f.role === 'sent' || (f.messages !== 0 && !(query.unreadOnly && f.unread === 0)))
      const seen = new Set(token.s ?? [])
      const { results, skipped } = await box.scan(
        worth,
        (session, folder) => this.matches(session, folder, query, { before: token.d, seen, want: Math.max(100, pageSize * 3), deadline }),
        { deadline }
      )
      // A folder with older matches left out is complete only down to its oldest row: no page goes past that.
      const horizon = Math.max(-Infinity, ...results.filter((r) => r.more).map((r) => r.oldest))
      const rows = results.flatMap((r) => r.rows).filter((r) => r.date >= horizon).sort((a, b) => b.date - a.date)
      const page = new Map()
      let next = horizon === -Infinity ? undefined : horizon
      for (const row of rows) {
        if (!page.has(row.threadId)) {
          if (page.size >= pageSize) {
            next = row.date
            break
          }
          page.set(row.threadId, [])
        }
        page.get(row.threadId).push(row)
      }
      const shown = [...page.values()].flatMap((matched) => matched.slice(0, 3))
      const messages = await this.summaries(box, shown)
      const threads = [...page].map(([id, matched]) => ({
        id,
        matches: matched.length,
        messages: matched.slice(0, 3).map((r) => messages.get(`${r.folder.raw}\0${r.uid}`)).filter(Boolean)
      }))
      const out = { threads: threads.filter((t) => t.messages.length), messagesFound: results.reduce((sum, r) => sum + r.found, 0) }
      if (next !== undefined) out.nextPageToken = encodeToken({ d: next, s: [...seen, ...page.keys()].slice(-500) })
      const notes = []
      if (skipped.length) {
        out.notSearched = skipped.map((s) => shownName(s.folder))
        const failed = skipped.find((s) => s.error)
        notes.push(`These folders were not searched${failed ? ` (${failed.error})` : ' (Yahoo was slow)'}: search them with in:"folder name".`)
      }
      if (query.words && worth.some((f) => f.role === 'spam')) notes.push("Yahoo doesn't index Spam, so words and subjects find nothing there. Use from: or dates for Spam.")
      if (notes.length) out.note = notes.join(' ')
      return out
    },

    async get_thread(box, args) {
      const { hits, skipped } = await this.locateThread(box, args.threadId)
      const places = hits.flatMap(({ folder, rows }) => rows.map((row) => ({ folder, uid: Number(row.UID), date: dateOf(row) }))).sort((a, b) => a.date - b.date)
      const recent = places.slice(-THREAD_BODIES)
      const view = { FULL_CONTENT: 'full', METADATA_ONLY: 'summary' }[args.messageFormat] ?? 'text'
      const messages = await this.summaries(box, recent, view === 'summary' ? PREVIEW : TEXT, view)
      const out = { id: String(args.threadId).trim(), messageCount: places.length, messages: recent.map((r) => messages.get(`${r.folder.raw}\0${r.uid}`)).filter(Boolean) }
      if (places.length > recent.length) out.note = `Only the newest ${recent.length} of ${places.length} messages are here.`
      if (skipped.length) out.notSearched = skipped.map((s) => shownName(s.folder))
      return out
    },

    async get_message(box, args) {
      const view = { FULL_CONTENT: 'full', METADATA_ONLY: 'summary' }[args.messageFormat] ?? 'text'
      const { folder, row } = await this.fetchMessage(box, args.messageId, view === 'summary' ? PREVIEW : TEXT)
      return this.message(row, folder, view)
    },

    async list_folders(box) {
      const folders = inOrder(await box.folders({ fresh: true }))
      return {
        folders: folders.map((f) => ({
          name: shownName(f),
          type: f.role ? 'system' : 'user',
          ...(f.messages !== undefined ? { messages: f.messages } : {}),
          ...(f.unread !== undefined ? { unread: f.unread } : {})
        }))
      }
    },

    async mark_thread(box, args) {
      const wanted = marks(args)
      const { hits, skipped } = await this.locateThread(box, args.threadId)
      const newest = hits.flatMap((h) => h.rows.map((row) => ({ folder: h.folder, row }))).sort((a, b) => dateOf(b.row) - dateOf(a.row))
      for (const { folder, rows } of hits) {
        const uids = rows.map((r) => Number(r.UID))
        await box.session.select(folder)
        if (wanted.unread === false) await store(box.session, uids, '+', '\\Seen')
        if (wanted.starred === false) await store(box.session, uids, '-', '\\Flagged')
      }
      // Unread and starred go on the newest message that came in, as in Yahoo's own list.
      const target = newest.find((n) => n.folder.role !== 'sent') ?? newest[0]
      if (wanted.unread || wanted.starred) {
        await box.session.select(target.folder)
        if (wanted.unread) await store(box.session, [Number(target.row.UID)], '-', '\\Seen')
        if (wanted.starred) await store(box.session, [Number(target.row.UID)], '+', '\\Flagged')
      }
      box.foldersChanged()
      return { threadId: String(args.threadId).trim(), ...wanted, ...leftOut(skipped) }
    },

    async mark_message(box, args) {
      const wanted = marks(args)
      const { uid } = await this.locate(box, args.messageId)
      if (wanted.unread !== undefined) await store(box.session, [uid], wanted.unread ? '-' : '+', '\\Seen')
      if (wanted.starred !== undefined) await store(box.session, [uid], wanted.starred ? '+' : '-', '\\Flagged')
      box.foldersChanged()
      return { messageId: String(args.messageId).trim(), ...wanted }
    },

    async move_thread(box, args) {
      const target = this.moveTarget(await box.folders(), args.folder)
      return this.moveThread(box, args.threadId, target)
    },
    async move_message(box, args) {
      const target = this.moveTarget(await box.folders(), args.folder)
      return this.moveMessage(box, args.messageId, target)
    },
    async trash_thread(box, args) {
      return this.moveThread(box, args.threadId, this.role(await box.folders(), 'trash'))
    },
    async untrash_thread(box, args) {
      return this.moveThread(box, args.threadId, this.role(await box.folders(), 'inbox'), { roles: ['trash'] })
    },
    async trash_message(box, args) {
      return this.moveMessage(box, args.messageId, this.role(await box.folders(), 'trash'))
    },
    async untrash_message(box, args) {
      return this.moveMessage(box, args.messageId, this.role(await box.folders(), 'inbox'), { only: 'trash' })
    },
    async mark_thread_spam(box, args) {
      return this.moveThread(box, args.threadId, this.role(await box.folders(), 'spam'))
    },
    async unmark_thread_spam(box, args) {
      return this.moveThread(box, args.threadId, this.role(await box.folders(), 'inbox'), { roles: ['spam'] })
    },
    async mark_message_spam(box, args) {
      return this.moveMessage(box, args.messageId, this.role(await box.folders(), 'spam'))
    },
    async unmark_message_spam(box, args) {
      return this.moveMessage(box, args.messageId, this.role(await box.folders(), 'inbox'), { only: 'spam' })
    },

    async create_folder(box, args) {
      const name = folderName(args.name)
      if ((await box.folders()).some((f) => f.name.toLowerCase() === name.toLowerCase())) throw badInput(`There already is a folder "${name}".`)
      await box.session.conn.command('CREATE', quote(encodeMailbox(name)))
      box.foldersChanged()
      return { name }
    },

    async rename_folder(box, args) {
      const folder = folderNamed(await box.folders(), args.folder)
      if (folder.role) throw badInput(`${shownName(folder)} is one of Yahoo's own folders and can't be renamed.`)
      const name = folderName(args.name)
      box.session.selected = undefined
      await box.session.conn.command('RENAME', quote(folder.raw), quote(encodeMailbox(name)))
      box.foldersChanged()
      return { name, was: folder.name }
    },

    async list_drafts(box, args) {
      const pageSize = pageSizeOf(args)
      const offset = args.pageToken ? Number(decodeToken(args.pageToken).o) || 0 : 0
      const query = parseQuery(args.query, { email: box.account.email, now: this.now() })
      if (query.folders || query.notFolders.length || query.files.length) throw badInput("list_drafts looks only in Drafts, and can't search by folder or attachment.")
      const folder = this.role(await box.folders(), 'drafts')
      await box.session.select(folder, { fresh: true })
      const uids = (await box.session.search(...(query.keys.length ? query.keys : ['ALL']))).reverse()
      const rows = (await box.session.fetch(uids.slice(offset, offset + pageSize), PREVIEW)).reverse()
      const out = { drafts: rows.map((row) => this.draft(box, row, folder)) }
      if (offset + pageSize < uids.length) out.nextPageToken = encodeToken({ o: offset + pageSize })
      return out
    },

    async get_draft(box, args) {
      const { folder, row } = await this.fetchMessage(box, args.draftId, TEXT, { only: 'drafts' })
      return this.draft(box, row, folder, args.messageFormat === 'FULL_CONTENT' ? 'full' : 'text')
    },

    async create_draft(box, args) {
      const reply = args.replyToMessageId ? replyHeaders((await this.fetchMessage(box, args.replyToMessageId, SUMMARY)).row) : {}
      return this.saveDraft(
        box,
        this.compose(box.account, {
          to: recipients(args.to, 'to'),
          cc: recipients(args.cc, 'cc'),
          bcc: recipients(args.bcc, 'bcc'),
          subject: args.subject || reply.subject || '',
          text: args.body ?? '',
          html: args.htmlBody,
          attachments: args.attachments ?? [],
          inReplyTo: reply.inReplyTo,
          references: reply.references
        })
      )
    },

    async update_draft(box, args) {
      const { row } = await this.fetchMessage(box, args.draftId, WHOLE, { only: 'drafts' })
      const old = parseMessage(bodyOf(row))
      const { text, html, files } = contents(old)
      const field = (name) => (args[name] !== undefined ? recipients(args[name], name) : addressesOf(header(old, name)))
      const saved = await this.saveDraft(
        box,
        this.compose(box.account, {
          to: field('to'),
          cc: field('cc'),
          bcc: field('bcc'),
          subject: args.subject ?? header(old, 'Subject') ?? '',
          text: args.body ?? (args.htmlBody !== undefined ? '' : text),
          html: args.htmlBody ?? (args.body !== undefined ? undefined : html),
          attachments: args.attachments ?? files,
          inReplyTo: header(old, 'In-Reply-To'),
          references: header(old, 'References')
        })
      )
      // Only once the new one is saved.
      await this.deleteDraft(box, args.draftId)
      return { ...saved, note: 'The draft has a new id.' }
    },

    async delete_draft(box, args) {
      await this.deleteDraft(box, args.draftId)
      return { draftId: String(args.draftId).trim(), deleted: true }
    }
  }

  draft(box, row, folder, view = 'summary') {
    box.remember(emailIdOf(row), folder, row.UID)
    const { id, ...rest } = this.message(row, folder, view)
    delete rest.unread
    delete rest.answered
    return { id, ...rest }
  }

  /** Fetches rows found by a search or a thread lookup, folder by folder. Keyed by folder and UID. */
  async summaries(box, places, items = PREVIEW, view = 'summary') {
    const out = new Map()
    for (const folder of new Set(places.map((p) => p.folder))) {
      await box.session.select(folder)
      for (const row of await box.session.fetch(places.filter((p) => p.folder === folder).map((p) => p.uid), items)) {
        box.remember(emailIdOf(row), folder, row.UID)
        out.set(`${folder.raw}\0${Number(row.UID)}`, this.message(row, folder, view))
      }
    }
    return out
  }

  role(folders, role) {
    const folder = folders.find((f) => f.role === role)
    if (!folder) throw notFound(`Yahoo didn't list a ${LABELS[role] ?? role} folder for this account.`)
    return folder
  }

  moveTarget(folders, name) {
    const folder = folderNamed(folders, name)
    if (['drafts', 'sent'].includes(folder.role)) throw badInput(`Mail can't be moved to ${shownName(folder)}.`)
    return folder
  }

  /** Moves messages of the open folder and notes where they went. */
  async move(box, folder, rows, target) {
    const res = await box.session.conn.command('UID MOVE', rows.map((r) => r.uid).join(','), quote(target.raw))
    for (const line of [...res.status, res.text]) {
      const match = /\[COPYUID \d+ ([\d:,]+) ([\d:,]+)\]/i.exec(line)
      if (!match) continue
      const [from, to] = [expand(match[1]), expand(match[2])]
      if (from.length !== to.length) continue
      for (const row of rows) if (from.includes(row.uid)) box.remember(row.id, target, to[from.indexOf(row.uid)])
    }
  }

  async moveMessage(box, id, target, options) {
    const { folder, uid } = await this.locate(box, id, options)
    if (folder.role === 'drafts') throw badInput("That's a draft. Use update_draft, or delete_draft to remove it.")
    if (folder.raw !== target.raw) await this.move(box, folder, [{ uid, id: String(id).trim() }], target)
    box.foldersChanged()
    return { messageId: String(id).trim(), folder: shownName(target) }
  }

  async moveThread(box, threadId, target, options) {
    const { hits, skipped } = await this.locateThread(box, threadId, options)
    // Your own replies stay in Sent, unless the thread is nowhere else.
    const received = hits.filter((h) => h.folder.role !== 'sent')
    const chosen = received.length ? received : hits
    let moved = 0
    for (const { folder, rows } of chosen) {
      if (folder.raw === target.raw) continue
      await box.session.select(folder)
      await this.move(box, folder, rows.map((r) => ({ uid: Number(r.UID), id: emailIdOf(r) })), target)
      moved += rows.length
    }
    box.foldersChanged()
    return { threadId: String(threadId).trim(), folder: shownName(target), messagesMoved: moved, ...(received.length && received.length < hits.length ? { note: 'Your own messages stay in Sent.' } : {}), ...leftOut(skipped) }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------------------------------------------------

  compose(account, message) {
    if (attachmentBytes(message.attachments) > MAX_BYTES) throw badInput('The attachments add up to more than 25 MB, the most Yahoo sends. Share big files with a link instead.')
    const domain = account.email.split('@')[1]
    return buildMime({ ...message, from: account.email, date: new Date(this.now()), messageId: `<mousse.${randomBytes(12).toString('hex')}@${domain}>`, boundary: this.boundary })
  }

  async saveDraft(box, mime) {
    const folder = this.role(await box.folders(), 'drafts')
    const res = await box.session.conn.command('APPEND', quote(folder.raw), '(\\Draft \\Seen)', { literal: Buffer.from(mime, 'utf8') })
    box.foldersChanged()
    await box.session.select(folder, { fresh: true })
    const uid = Number(/APPENDUID \d+ (\d+)/i.exec(res.text)?.[1]) || (await box.session.search('HEADER Message-ID', quote(header({ headers: headersOf(mime) }, 'Message-ID')))).at(-1)
    const [row] = uid ? await box.session.fetch([uid], PREVIEW) : []
    if (!row) return { saved: true, note: "Saved in Drafts. Yahoo hadn't listed it yet, so its id isn't known: use list_drafts." }
    return this.draft(box, row, folder)
  }

  async deleteDraft(box, id) {
    const { uid } = await this.locate(box, id, { only: 'drafts' })
    await store(box.session, [uid], '+', '\\Deleted')
    await box.session.conn.command('UID EXPUNGE', String(uid))
    box.foldersChanged()
  }

  /** Sends one message, then looks for the copy Yahoo files in Sent, for its ids. */
  async send(account, mime) {
    const headers = headersOf(mime)
    const to = [...new Set(['To', 'Cc', 'Bcc'].flatMap((name) => addressesOf(header({ headers }, name))).map((a) => a.toLowerCase()))]
    if (!to.length) throw badInput('Add at least one recipient in to, cc or bcc.')
    try {
      await sendMail({ ...this.smtp, user: account.email, password: account.appPassword ?? '', from: account.email, recipients: to, data: withoutBcc(mime) })
    } catch (err) {
      throw explainMailError(err, account.email, this.smtp.host)
    }
    const messageId = header({ headers }, 'Message-ID')
    for (let attempt = 0; attempt < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, this.sentLookupDelayMs))
      // It went out: a failure from here on must not read as a failed send.
      const found = await this.pool
        .run(account, async (box) => {
          const folder = this.role(await box.folders(), 'sent')
          await box.session.select(folder, { fresh: true })
          const uid = (await box.session.search('HEADER Message-ID', quote(messageId))).at(-1)
          const [row] = uid ? await box.session.fetch([uid], PLACE) : []
          if (row) box.remember(emailIdOf(row), folder, uid)
          return row
        })
        .catch(() => undefined)
      if (found) return { sent: true, id: emailIdOf(found), threadId: threadIdOf(found), to }
    }
    return { sent: true, to, note: 'Sent. Yahoo puts the copy in Sent within about half a minute, so it has no id yet.' }
  }

  /** Marks the original as answered or forwarded, as Yahoo's own app does. Not worth failing a sent mail for. */
  async flag(account, id, flag) {
    await this.pool
      .run(account, async (box) => {
        const { uid } = await this.locate(box, id)
        await store(box.session, [uid], '+', flag)
      })
      .catch(() => {})
  }

  sends = {
    async send_message(account, args) {
      if (args.draftId) return this.sendDraft(account, args.draftId)
      const message = { to: recipients(args.to, 'to'), cc: recipients(args.cc, 'cc'), bcc: recipients(args.bcc, 'bcc') }
      if (!message.to.length && !message.cc.length && !message.bcc.length) throw badInput('Add at least one recipient in to, cc or bcc (or pass draftId to send a draft).')
      const original = args.replyToMessageId ? await this.pool.run(account, (box) => this.fetchMessage(box, args.replyToMessageId, SUMMARY)) : undefined
      const reply = original ? replyHeaders(original.row) : {}
      const sent = await this.send(
        account,
        this.compose(account, { ...message, subject: args.subject || reply.subject || '', text: args.body ?? '', html: args.htmlBody, attachments: args.attachments ?? [], inReplyTo: reply.inReplyTo, references: reply.references })
      )
      if (original) await this.flag(account, args.replyToMessageId, '\\Answered')
      return sent
    },

    async reply(account, args) {
      if (!args.body && !args.htmlBody) throw badInput('Write the reply in body or htmlBody.')
      const { row } = await this.pool.run(account, (box) => this.fetchMessage(box, args.messageId, SUMMARY))
      const original = parseMessage(bodyOf(row))
      const own = (address) => sameEmail(address, account.email)
      let to = recipients(args.to, 'to')
      let cc = recipients(args.cc, 'cc')
      if (!to.length) {
        to = addressesOf(header(original, 'Reply-To') || header(original, 'From'))
        if (to.every(own)) to = addressesOf(header(original, 'To')) // replying to a message you sent: go to its recipients
      }
      if (args.replyAll) {
        const taken = new Set([...to, ...cc].map((a) => a.toLowerCase()))
        for (const address of [...addressesOf(header(original, 'To')), ...addressesOf(header(original, 'Cc'))]) {
          if (own(address) || taken.has(address.toLowerCase())) continue
          taken.add(address.toLowerCase())
          cc = [...cc, address]
        }
      }
      if (!to.length) throw badInput('The message has no address to reply to. Pass one in to.')
      const sent = await this.send(
        account,
        this.compose(account, { to, cc, bcc: recipients(args.bcc, 'bcc'), text: args.body ?? '', html: args.htmlBody, attachments: args.attachments ?? [], ...replyHeaders(row) })
      )
      await this.flag(account, args.messageId, '\\Answered')
      return sent
    },

    async forward(account, args) {
      const message = { to: recipients(args.to, 'to'), cc: recipients(args.cc, 'cc'), bcc: recipients(args.bcc, 'bcc') }
      if (!message.to.length && !message.cc.length && !message.bcc.length) throw badInput('Add at least one recipient in to, cc or bcc.')
      const { row } = await this.pool.run(account, (box) => this.fetchMessage(box, args.messageId, WHOLE))
      const original = parseMessage(bodyOf(row))
      const { text, html, files } = contents(original)
      const facts = ['From', 'Date', 'Subject', 'To', 'Cc'].map((name) => [name, header(original, name)]).filter(([, value]) => value)
      const note = args.body ?? (args.htmlBody ? htmlToText(args.htmlBody) : '')
      const title = '----- Forwarded message -----'
      const plain = `${note ? `${note}\n\n` : ''}${title}\n${facts.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${text || htmlToText(html)}`
      let rich
      if (args.htmlBody || html) {
        const breaks = (value) => escapeHtml(value).replace(/\n/g, '<br>')
        const top = args.htmlBody ?? breaks(args.body ?? '')
        rich = `${top ? `${top}<br><br>` : ''}<div>${title}<br>${facts.map(([k, v]) => `${k}: ${escapeHtml(v)}`).join('<br>')}<br><br>${html || breaks(text)}</div>`
      }
      // New inline images use cid:attN by their place in args.attachments; the original's keep their own Content-ID.
      const added = (args.attachments ?? []).map((a, i) => ({ ...a, contentId: `att${i}` }))
      const subject = header(original, 'Subject') ?? ''
      const sent = await this.send(
        account,
        this.compose(account, { ...message, subject: /^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`, text: plain, html: rich, attachments: [...files, ...added], references: replyHeaders(row).references })
      )
      await this.flag(account, args.messageId, '$Forwarded')
      return { ...sent, originalMessageId: args.messageId }
    }
  }

  async sendDraft(account, draftId) {
    const { row } = await this.pool.run(account, (box) => this.fetchMessage(box, draftId, WHOLE, { only: 'drafts' }))
    let mime = bodyOf(row)
    const headers = parseMessage(mime).headers
    const missing = []
    if (!header({ headers }, 'From')) missing.push(`From: ${account.email}`)
    if (!header({ headers }, 'Date')) missing.push(`Date: ${new Date(this.now()).toUTCString().replace('GMT', '+0000')}`)
    if (!header({ headers }, 'Message-ID')) missing.push(`Message-ID: <mousse.${randomBytes(12).toString('hex')}@${account.email.split('@')[1]}>`)
    mime = `${missing.map((line) => `${line}\r\n`).join('')}${mime.toString('utf8').replace(/\r?\n/g, '\r\n')}`
    const sent = await this.send(account, mime)
    try {
      await this.pool.run(account, (box) => this.deleteDraft(box, draftId))
    } catch {
      return { ...sent, note: `${sent.note ? `${sent.note} ` : ''}The draft is still in Drafts: Yahoo didn't let it be removed.` }
    }
    return sent
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

const store = (session, uids, sign, flag) => session.conn.command('UID STORE', uids.join(','), `${sign}FLAGS.SILENT`, `(${flag})`)

const leftOut = (skipped) => (skipped.length ? { notChecked: skipped.map((s) => shownName(s.folder)) } : {})

function marks(args) {
  const out = {}
  for (const key of ['unread', 'starred']) if (typeof args[key] === 'boolean') out[key] = args[key]
  if (!Object.keys(out).length) throw badInput('Pass unread or starred, each true or false.')
  return out
}

function folderName(value) {
  const name = String(value ?? '').trim()
  if (!name || /[\x00-\x1f\x7f%*]/.test(name) || /^\/|\/$|\/\//.test(name)) throw badInput('Give the folder a name, without % or *. Use Parent/Child for a folder inside another.')
  if (ALIASES[name.toLowerCase()]) throw badInput(`"${name}" is the name of one of Yahoo's own folders.`)
  return name
}

/** "4,7:9" → [4, 7, 8, 9] */
function expand(set) {
  return set.split(',').flatMap((piece) => {
    const [a, b = a] = piece.split(':').map(Number)
    const [low, high] = [Math.min(a, b), Math.max(a, b)]
    return Array.from({ length: Math.min(high - low + 1, 10_000) }, (_, i) => low + i)
  })
}

function hasFiles(row, wanted) {
  if (!wanted.length) return true
  const names = attachmentsOf(row.BODYSTRUCTURE).map((a) => a.filename.toLowerCase())
  return wanted.every(({ name, not }) => names.some((n) => n.includes(name)) !== not)
}

const headersOf = (mime) => {
  const end = mime.indexOf('\r\n\r\n')
  return parseMessage(Buffer.from(end < 0 ? mime : mime.slice(0, end + 4), 'utf8')).headers
}

/** The subject and threading headers of a reply to a fetched message. */
function replyHeaders(row) {
  const original = parseMessage(bodyOf(row))
  const parent = header(original, 'Message-ID')
  return {
    subject: reSubject(header(original, 'Subject')),
    ...(parent ? { inReplyTo: parent, references: [header(original, 'References') ?? header(original, 'In-Reply-To'), parent].filter(Boolean).join(' ') } : {})
  }
}

/** The bodies of a parsed message, and its files ready to attach again. */
function contents(message) {
  const { text = '', html } = bodiesOf(message)
  const files = []
  const walk = (part) => {
    if (part.parts) return part.parts.forEach(walk)
    const disposition = header(part, 'Content-Disposition') ?? ''
    if (!part.filename && !/^\s*attachment/i.test(disposition)) return
    const contentId = header(part, 'Content-ID')?.replace(/^\s*<|>\s*$/g, '')
    const inline = Boolean(contentId) && !/^\s*attachment/i.test(disposition)
    files.push({ content: Buffer.from(part.body.data ?? '', 'base64url'), filename: part.filename, mimeType: part.mimeType, inline, ...(inline ? { contentId } : {}) })
  }
  walk(message)
  return { text, html, files }
}

/** Drops every Bcc header (folded lines too) from the header block only: SMTP carries Bcc in the envelope. */
export function withoutBcc(message) {
  const split = message.indexOf('\r\n\r\n')
  const kept = []
  let dropping = false
  for (const line of message.slice(0, split).split('\r\n')) {
    if (!/^[ \t]/.test(line)) dropping = /^bcc\s*:/i.test(line)
    if (!dropping) kept.push(line)
  }
  return `${kept.join('\r\n')}${message.slice(split)}`
}
