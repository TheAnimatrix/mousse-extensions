// Gmail for app-password accounts: Google's tool names and shapes, run over IMAP (imap.gmail.com:993) and SMTP
// (smtp.gmail.com:465) with Gmail's IMAP extensions: X-GM-RAW (Gmail search), X-GM-THRID (threads), X-GM-MSGID
// (message ids, shown in hex like the Gmail API) and X-GM-LABELS (labels).
import { randomBytes } from 'node:crypto'
import {
  appPasswordRefused,
  GmailError,
  imapTurnedOff,
  mailServerBusy,
  mailServerSaid,
  mailServerUnreachable,
  notAvailableForAppPassword
} from './errors.mjs'
import { addressesOf, bareAddress, GmailRest, header, reSubject, splitAddresses } from './gmail-rest.mjs'
import { decodeMailbox, encodeMailbox, fetchObject, ImapConnection, ImapError, quote } from './imap.mjs'
import { attachmentBytes, buildMime, htmlToText } from './mime.mjs'
import { bodiesOf, parseMessage, readHeaders } from './mime-parse.mjs'
import { sendMail, SmtpError } from './smtp.mjs'

export const IMAP = { host: 'imap.gmail.com', port: 993, secure: true }
export const SMTP = { host: 'smtp.gmail.com', port: 465, secure: true }
const IDLE_MS = 120_000
/** Someone is looking at the dialog while an account is checked: give up sooner than a tool call does. */
const CHECK_TIMEOUT_MS = 15_000
const MAX_BYTES = 25 * 1024 * 1024

/** Tools that have no IMAP equivalent. */
export const NOT_OVER_IMAP = new Set(['create_filter', 'list_filters'])

const HEADER_FIELDS = 'FROM TO CC BCC REPLY-TO SUBJECT DATE MESSAGE-ID REFERENCES IN-REPLY-TO'
const SUMMARY = `(UID X-GM-MSGID X-GM-THRID X-GM-LABELS FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (${HEADER_FIELDS})])`
const FULL = '(UID X-GM-MSGID X-GM-THRID X-GM-LABELS FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[])'

// Gmail API label ids and their IMAP forms. UNREAD and STARRED are flags; the rest are X-GM-LABELS.
const SYSTEM_LABELS = { INBOX: '\\Inbox', IMPORTANT: '\\Important', SENT: '\\Sent', DRAFT: '\\Draft', TRASH: '\\Trash', SPAM: '\\Spam' }
const FROM_IMAP_LABEL = Object.fromEntries(Object.entries(SYSTEM_LABELS).map(([id, imap]) => [imap.toLowerCase(), id]))
FROM_IMAP_LABEL['\\starred'] = 'STARRED'

const toHex = (dec) => BigInt(dec).toString(16)
function toDec(hex, what) {
  if (typeof hex !== 'string' || !/^[0-9a-f]{1,16}$/i.test(hex.trim())) {
    throw new GmailError(`${hex} isn't a Gmail ${what} id. Use an id from a search or list result of the same account.`, { code: 'bad_input' })
  }
  return BigInt(`0x${hex.trim()}`).toString()
}
const asString = (value) => (Buffer.isBuffer(value) ? value.toString('utf8') : value == null ? '' : String(value))
const list = (value) => (Array.isArray(value) ? value : value == null || value === '' ? [] : [value])
const encodeToken = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
function decodeToken(token) {
  try {
    return JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'))
  } catch {
    throw new GmailError("That pageToken isn't from this account's last result. Start the search again without it.", { code: 'bad_input' })
  }
}

/** Turns IMAP and SMTP failures into plain-words GmailErrors. */
export function explainMailError(err, email, host) {
  if (err instanceof GmailError) return err
  const said = err?.text ?? err?.message ?? String(err)
  if (err?.network) return mailServerUnreachable(email, host, err)
  if (/not enabled for IMAP|IMAP access is disabled|IMAP is disabled|IMAP use/i.test(said)) return imapTurnedOff(email, said)
  if (err instanceof SmtpError && (err.code === 535 || err.code === 534 || err.code === 530)) return appPasswordRefused(email)
  if (
    err instanceof ImapError &&
    (err.code === 'AUTHENTICATIONFAILED' || err.code === 'AUTHORIZATIONFAILED' || /Invalid credentials|Application-specific password|Web login required|authentication failed/i.test(said))
  ) {
    return appPasswordRefused(email)
  }
  if (/Too many simultaneous connections|bandwidth limits|OVERQUOTA|try again later|THROTTLED/i.test(said) || err?.code === 421 || err?.code === 454) {
    return mailServerBusy(email, said)
  }
  return mailServerSaid(email, host, said)
}

class Session {
  constructor(conn) {
    this.conn = conn
    this.boxes = []
    this.selected = undefined
  }

  /** Reads the folder and label list; special folders are found by their RFC 6154 flags, so any language works. */
  async loadBoxes() {
    const res = await this.conn.command('LIST', '""', '"*"')
    this.boxes = []
    for (const tokens of res.untagged) {
      if (String(tokens[0]).toUpperCase() !== 'LIST') continue
      const flags = list(tokens[1]).map((f) => asString(f).toLowerCase())
      const raw = asString(tokens[3])
      const role = ['all', 'trash', 'junk', 'drafts', 'sent', 'flagged', 'important'].find((r) => flags.includes(`\\${r}`))
      this.boxes.push({ raw, name: decodeMailbox(raw), flags, role: role === 'junk' ? 'spam' : role, selectable: !flags.includes('\\noselect') })
    }
  }

  box(role) {
    const found = role === 'inbox' ? this.boxes.find((b) => b.raw.toUpperCase() === 'INBOX') : this.boxes.find((b) => b.role === role)
    if (!found) throw new GmailError(`Gmail didn't list its ${role === 'all' ? 'All Mail' : role} folder over IMAP, so this can't run.`, { code: 'mail_server' })
    return found
  }

  async select(role) {
    const box = this.box(role)
    if (this.selected !== box.raw) {
      this.selected = undefined // a failed SELECT leaves nothing selected
      await this.conn.command('SELECT', quote(box.raw))
      this.selected = box.raw
    }
    return box
  }

  async search(...criteria) {
    const res = await this.conn.command('UID SEARCH', ...criteria)
    const uids = []
    for (const tokens of res.untagged) if (String(tokens[0]).toUpperCase() === 'SEARCH') uids.push(...tokens.slice(1).map(Number))
    return uids.sort((a, b) => a - b)
  }

  async searchRaw(query) {
    const q = String(query ?? '').trim()
    if (!q) return this.search('ALL')
    const quoted = quote(q)
    return typeof quoted === 'string' ? this.search('X-GM-RAW', quoted) : this.search('CHARSET UTF-8 X-GM-RAW', quoted)
  }

  async fetch(uids, items) {
    const out = []
    if (!uids.length) return out
    for (let i = 0; i < uids.length; i += 200) {
      const batch = uids.slice(i, i + 200)
      const asked = new Set(batch.map(String))
      const res = await this.conn.command('UID FETCH', batch.join(','), items)
      for (const tokens of res.untagged) {
        if (String(tokens[1]).toUpperCase() !== 'FETCH' || !Array.isArray(tokens[2])) continue
        // Skip unsolicited FETCH updates (flag changes from elsewhere): only rows for the UIDs asked for.
        const row = fetchObject(tokens[2])
        if (asked.has(String(row.UID)) && !out.some((r) => r.UID === row.UID)) out.push(row)
      }
    }
    return out.sort((a, b) => Number(a.UID) - Number(b.UID))
  }
}

function bodyOf(fetched) {
  const key = Object.keys(fetched).find((k) => k.startsWith('BODY['))
  return key ? fetched[key] : undefined
}

function displayNames(headers) {
  const out = []
  for (const name of ['From', 'To', 'Cc', 'Bcc']) {
    for (const address of splitAddresses(header({ headers }, name))) {
      const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(address)
      if (match && match[1]) out.push({ displayName: match[1].trim(), emailAddress: match[2].trim() })
    }
  }
  return out
}

export function labelIdsOf(fetched) {
  const ids = new Set()
  for (const raw of list(fetched['X-GM-LABELS'])) {
    const label = asString(raw)
    ids.add(FROM_IMAP_LABEL[label.toLowerCase()] ?? decodeMailbox(label))
  }
  const flags = list(fetched.FLAGS).map((f) => asString(f).toLowerCase())
  if (!flags.includes('\\seen')) ids.add('UNREAD')
  if (flags.includes('\\flagged')) ids.add('STARRED')
  if (flags.includes('\\draft')) ids.add('DRAFT')
  return [...ids]
}

export class AppPasswordGmail {
  constructor({ imap = IMAP, smtp = SMTP, idleMs = IDLE_MS, boundary, timeoutMs, sentLookupDelayMs = 700 } = {}) {
    this.imap = imap
    this.smtp = smtp
    this.idleMs = idleMs
    this.timeoutMs = timeoutMs
    this.sentLookupDelayMs = sentLookupDelayMs
    this.sessions = new Map() // account key → { session, chain, timer }
    this.composer = new ImapComposer({ gmail: this, boundary })
  }

  viewUrl(account, threadHex) {
    return `https://mail.google.com/mail/?authuser=${encodeURIComponent(account.email)}#all/${threadHex}`
  }

  async connect(account, timeoutMs = this.timeoutMs) {
    const conn = new ImapConnection({ ...this.imap, ...(timeoutMs ? { timeoutMs } : {}) })
    try {
      await conn.open()
      await conn.login(account.email, account.appPassword ?? '')
      const session = new Session(conn)
      await session.loadBoxes()
      return session
    } catch (err) {
      conn.close()
      throw explainMailError(err, account.email, this.imap.host)
    }
  }

  /** Signs in to Gmail once with this account and lets go; throws a GmailError when it doesn't work. */
  async check(account) {
    const session = await this.connect(account, this.timeoutMs ?? CHECK_TIMEOUT_MS)
    session.conn.close()
  }

  /** Runs `fn(session)` on the account's IMAP connection, one call at a time per account. */
  withSession(account, fn) {
    if (!account.appPassword) return Promise.reject(appPasswordRefused(account.email))
    let entry = this.sessions.get(account.key)
    if (!entry) {
      entry = { chain: Promise.resolve() }
      this.sessions.set(account.key, entry)
    }
    const run = entry.chain.then(async () => {
      clearTimeout(entry.timer)
      if (!entry.session || entry.session.conn.closed) entry.session = await this.connect(account)
      try {
        return await fn(entry.session)
      } catch (err) {
        if (err instanceof ImapError && err.network) entry.session = undefined
        throw explainMailError(err, account.email, this.imap.host)
      } finally {
        entry.timer = setTimeout(() => {
          entry.session?.conn.close()
          entry.session = undefined
        }, this.idleMs)
        entry.timer.unref?.()
      }
    })
    entry.chain = run.catch(() => {})
    return run
  }

  close() {
    for (const entry of this.sessions.values()) {
      clearTimeout(entry.timer)
      entry.session?.conn.close()
    }
    this.sessions.clear()
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Shapes
  // -------------------------------------------------------------------------------------------------------------------

  message(account, fetched, format = 'PLAIN_TEXT') {
    const raw = bodyOf(fetched)
    const parsed = raw ? parseMessage(raw) : { headers: [] }
    const headers = parsed.headers
    const threadId = toHex(fetched['X-GM-THRID'])
    const internal = Date.parse(asString(fetched.INTERNALDATE))
    const out = {
      id: toHex(fetched['X-GM-MSGID']),
      threadId,
      sender: addressesOf(header({ headers }, 'From'))[0] ?? bareAddress(header({ headers }, 'From')),
      toRecipients: addressesOf(header({ headers }, 'To')),
      ccRecipients: addressesOf(header({ headers }, 'Cc')),
      bccRecipients: addressesOf(header({ headers }, 'Bcc')),
      date: Number.isFinite(internal) ? new Date(internal).toISOString().replace(/\.\d{3}Z$/, 'Z') : header({ headers }, 'Date'),
      labelIds: labelIdsOf(fetched),
      sizeEstimate: Number(fetched['RFC822.SIZE']) || undefined,
      viewUrl: this.viewUrl(account, threadId)
    }
    const names = displayNames(headers)
    if (names.length) out.addressDisplayNames = names
    if (format !== 'METADATA_ONLY') out.subject = header({ headers }, 'Subject') ?? ''
    const hasBody = fetched['BODY[]'] !== undefined
    if (['PLAIN_TEXT', 'FULL_CONTENT', 'RAW'].includes(format) && hasBody) {
      const { text, html, attachments } = bodiesOf(parsed)
      const plain = text ?? (html ? htmlToText(html) : '')
      out.snippet = plain.replace(/\s+/g, ' ').trim().slice(0, 160)
      if (format !== 'RAW') out.plaintextBody = plain
      if (format === 'FULL_CONTENT' && html !== undefined) out.htmlBody = html
      if (attachments.length) {
        out.attachments = attachments
        out.attachmentIds = attachments.map((a) => a.id)
      }
    }
    if (format === 'RAW' && hasBody) out.raw = Buffer.from(raw).toString('base64url')
    return out
  }

  fetchItemsFor(format) {
    return ['MINIMAL', 'METADATA_ONLY'].includes(format) ? SUMMARY : FULL
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Finding messages
  // -------------------------------------------------------------------------------------------------------------------

  /** UIDs of a thread (or message) in the first of `roles` that has it. */
  async locate(session, kind, hex, roles = ['all', 'trash', 'spam']) {
    const dec = toDec(hex, kind === 'X-GM-THRID' ? 'thread' : 'message')
    for (const role of roles) {
      const box = session.boxes.find((b) => b.role === role || (role === 'inbox' && b.raw.toUpperCase() === 'INBOX'))
      if (!box) continue
      await session.select(role)
      const uids = await session.search(kind, dec)
      if (uids.length) return { role, uids }
    }
    throw new GmailError(`No ${kind === 'X-GM-THRID' ? 'thread' : 'message'} ${hex} in this account. Ids belong to the account they came from.`, {
      code: 'not_found'
    })
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------------------------------------------------

  /** Runs one tool for an app-password account. Returns plain data; the caller adds `account`. */
  async call(account, name, args) {
    if (NOT_OVER_IMAP.has(name)) throw notAvailableForAppPassword(name, account.email)
    if (name === 'send_message') return this.composer.sendMessage(account, args)
    if (name === 'reply') return this.composer.reply(account, args)
    if (name === 'forward') return this.composer.forward(account, args)
    const tool = this.tools[name]
    if (!tool) throw notAvailableForAppPassword(name, account.email)
    return this.withSession(account, (session) => tool.call(this, account, session, args))
  }

  tools = {
    async search_threads(account, session, args) {
      const pageSize = Math.min(Math.max(Number(args.pageSize) || 20, 1), 50)
      const token = args.pageToken ? decodeToken(args.pageToken) : { b: Infinity, s: [] }
      await session.select('all')
      const uids = (await session.searchRaw(args.query)).reverse() // newest first
      const remaining = uids.filter((uid) => uid < (token.b ?? Infinity))
      const seen = new Set(token.s ?? [])
      const page = [] // thread ids (decimal)
      let lowest
      for (let i = 0; i < remaining.length && page.length < pageSize; i += 100) {
        const batch = remaining.slice(i, i + 100)
        const fetched = (await session.fetch(batch, '(UID X-GM-THRID)')).sort((a, b) => Number(b.UID) - Number(a.UID))
        for (const f of fetched) {
          lowest = Number(f.UID)
          const thread = asString(f['X-GM-THRID'])
          if (!seen.has(thread)) {
            seen.add(thread)
            page.push(thread)
          }
          if (page.length >= pageSize) break
        }
      }
      const threads = []
      for (const thread of page) {
        const all = await session.fetch(await session.search('X-GM-THRID', thread), SUMMARY)
        const messages = all.filter((f) => !labelIdsOf(f).includes('DRAFT'))
        const threadHex = toHex(thread)
        threads.push({
          id: threadHex,
          messageCount: messages.length,
          viewUrl: this.viewUrl(account, threadHex),
          messages: messages.slice(-5).map((f) => this.message(account, f, args.view === 'THREAD_VIEW_METADATA_ONLY' ? 'METADATA_ONLY' : 'MINIMAL'))
        })
      }
      const out = { threads, resultCountEstimate: uids.length }
      if (lowest !== undefined && remaining.some((uid) => uid < lowest)) out.nextPageToken = encodeToken({ b: lowest, s: [...seen] })
      if (args.includeTrash) out.note = 'includeTrash is not available for app-password accounts: Trash and Spam were not searched.'
      return out
    },

    async get_thread(account, session, args) {
      const format = args.messageFormat ?? 'PLAIN_TEXT'
      const { uids } = await this.locate(session, 'X-GM-THRID', args.threadId)
      const fetched = (await session.fetch(uids, this.fetchItemsFor(format))).filter((f) => !labelIdsOf(f).includes('DRAFT'))
      const threadId = args.threadId.trim().toLowerCase()
      return { id: threadId, messageCount: fetched.length, viewUrl: this.viewUrl(account, threadId), messages: fetched.map((f) => this.message(account, f, format)) }
    },

    async get_message(account, session, args) {
      const format = args.messageFormat ?? 'PLAIN_TEXT'
      const { uids } = await this.locate(session, 'X-GM-MSGID', args.messageId)
      const [fetched] = await session.fetch(uids.slice(0, 1), this.fetchItemsFor(format))
      return this.message(account, fetched, format)
    },

    async list_labels(account, session) {
      const labels = Object.keys(SYSTEM_LABELS)
        .concat('STARRED', 'UNREAD')
        .map((id) => ({ id, name: id, type: 'system' }))
      for (const box of session.boxes) {
        if (box.role || !box.selectable || box.raw.toUpperCase() === 'INBOX' || /^\[(Gmail|Google Mail)\]/i.test(box.name)) continue
        labels.push({ id: box.name, name: box.name, type: 'user' })
      }
      return { labels }
    },

    async label_thread(account, session, args) {
      await this.changeLabels(session, 'X-GM-THRID', args.threadId, list(args.labelIds), [])
      return {}
    },
    async unlabel_thread(account, session, args) {
      await this.changeLabels(session, 'X-GM-THRID', args.threadId, [], list(args.labelIds))
      return {}
    },
    async label_message(account, session, args) {
      await this.changeLabels(session, 'X-GM-MSGID', args.messageId, list(args.labelIds), [])
      return {}
    },
    async unlabel_message(account, session, args) {
      await this.changeLabels(session, 'X-GM-MSGID', args.messageId, [], list(args.labelIds))
      return {}
    },
    async update_message_labels(account, session, args) {
      const add = list(args.addLabelIds)
      const remove = list(args.removeLabelIds)
      if (!add.length && !remove.length) throw new GmailError('Pass addLabelIds or removeLabelIds.', { code: 'bad_input' })
      const uids = await this.changeLabels(session, 'X-GM-MSGID', args.messageId, add, remove)
      const [fetched] = await session.fetch(uids.slice(0, 1), '(UID X-GM-LABELS FLAGS)')
      return { messageId: args.messageId, labelIds: fetched ? labelIdsOf(fetched) : [] }
    },

    async trash_thread(account, session, args) {
      return this.move(session, 'X-GM-THRID', args.threadId, ['all', 'spam'], 'trash')
    },
    async untrash_thread(account, session, args) {
      return this.move(session, 'X-GM-THRID', args.threadId, ['trash'], 'inbox')
    },
    async trash_message(account, session, args) {
      return this.move(session, 'X-GM-MSGID', args.messageId, ['all', 'spam'], 'trash')
    },
    async untrash_message(account, session, args) {
      return this.move(session, 'X-GM-MSGID', args.messageId, ['trash'], 'inbox')
    },
    async mark_thread_spam(account, session, args) {
      return this.move(session, 'X-GM-THRID', args.threadId, ['all'], 'spam')
    },
    async unmark_thread_spam(account, session, args) {
      return this.move(session, 'X-GM-THRID', args.threadId, ['spam'], 'inbox')
    },
    async mark_message_spam(account, session, args) {
      return this.move(session, 'X-GM-MSGID', args.messageId, ['all'], 'spam')
    },
    async unmark_message_spam(account, session, args) {
      return this.move(session, 'X-GM-MSGID', args.messageId, ['spam'], 'inbox')
    },

    async create_label(account, session, args) {
      const name = String(args.displayName ?? '').trim()
      if (!name) throw new GmailError('Give the label a displayName.', { code: 'bad_input' })
      await session.conn.command('CREATE', quote(encodeMailbox(name)))
      await session.loadBoxes()
      return { labelId: name, name, labelType: 'user' }
    },

    async update_label(account, session, args) {
      const box = this.userLabel(session, args.labelId)
      const name = String(args.displayName ?? '').trim()
      if (!name) throw notAvailableForAppPassword('update_label (only renaming works)', account.email)
      if (session.selected === box.raw) session.selected = undefined
      await session.conn.command('RENAME', quote(box.raw), quote(encodeMailbox(name)))
      await session.loadBoxes() // nested labels (Old/Sub) were renamed too
      return { labelId: name, name, labelType: 'user' }
    },

    async list_drafts(account, session, args) {
      const pageSize = Math.min(Math.max(Number(args.pageSize) || 20, 1), 50)
      const offset = args.pageToken ? Number(decodeToken(args.pageToken).o) || 0 : 0
      await session.select('drafts')
      const uids = (await session.searchRaw(args.query)).reverse()
      const pageUids = uids.slice(offset, offset + pageSize)
      const full = args.view === 'DRAFT_VIEW_FULL'
      const fetched = (await session.fetch(pageUids, full ? FULL : SUMMARY)).sort((a, b) => Number(b.UID) - Number(a.UID))
      const drafts = fetched.map((f) => this.draft(account, f, full ? 'PLAIN_TEXT' : 'METADATA_ONLY'))
      const out = { drafts }
      if (offset + pageSize < uids.length) out.nextPageToken = encodeToken({ o: offset + pageSize })
      return out
    },

    async get_draft(account, session, args) {
      const format = args.messageFormat ?? 'PLAIN_TEXT'
      const { uids } = await this.locate(session, 'X-GM-MSGID', args.draftId, ['drafts'])
      const [fetched] = await session.fetch(uids.slice(0, 1), this.fetchItemsFor(format))
      return this.draft(account, fetched, format)
    },

    async create_draft(account, session, args) {
      const mime = await this.draftMime(account, session, args)
      return this.saveDraft(account, session, mime)
    },

    async update_draft(account, session, args) {
      const { uids } = await this.locate(session, 'X-GM-MSGID', args.draftId, ['drafts'])
      const [old] = await session.fetch(uids.slice(0, 1), FULL)
      const parsed = parseMessage(bodyOf(old))
      const { text, html, attachments } = bodiesOf(parsed)
      const keep = (key, value) => (args[key] !== undefined ? args[key] : value)
      if (args.attachments === undefined && attachments.length) {
        throw notAvailableForAppPassword('update_draft on a draft with attachments', account.email)
      }
      const mime = buildMime({
        from: account.email,
        to: keep('to', addressesOf(header(parsed, 'To'))),
        cc: keep('cc', addressesOf(header(parsed, 'Cc'))),
        bcc: keep('bcc', addressesOf(header(parsed, 'Bcc'))),
        subject: keep('subject', header(parsed, 'Subject') ?? ''),
        text: keep('body', text ?? ''),
        html: args.htmlBody !== undefined ? args.htmlBody : args.body !== undefined ? undefined : html,
        attachments: args.attachments ?? [],
        inReplyTo: header(parsed, 'In-Reply-To'),
        references: header(parsed, 'References'),
        boundary: this.composer.boundary
      })
      const saved = await this.saveDraft(account, session, mime)
      await session.select('drafts')
      await session.conn.command('UID STORE', String(old.UID), '+FLAGS.SILENT', '(\\Deleted)')
      await session.conn.command('UID EXPUNGE', String(old.UID))
      return { ...saved, note: 'Saving a draft over IMAP gives it a new id.' }
    }
  }

  draft(account, fetched, format) {
    const message = this.message(account, fetched, format)
    return { ...message, id: message.id, messageId: message.id }
  }

  userLabel(session, labelId) {
    const wanted = String(labelId ?? '').trim()
    const box = session.boxes.find((b) => !b.role && b.raw.toUpperCase() !== 'INBOX' && b.name.toLowerCase() === wanted.toLowerCase())
    if (!box) {
      const names = session.boxes.filter((b) => !b.role && b.selectable && b.raw.toUpperCase() !== 'INBOX' && !/^\[(Gmail|Google Mail)\]/i.test(b.name)).map((b) => b.name)
      throw new GmailError(`No label ${wanted} in this account. Labels: ${names.length ? names.join(', ') : 'none yet'}. System labels: ${[...Object.keys(SYSTEM_LABELS), 'STARRED', 'UNREAD'].join(', ')}.`, {
        code: 'bad_input'
      })
    }
    return box
  }

  /** Adds and removes Gmail API label ids on a thread or message. Returns the UIDs changed (in All Mail). */
  async changeLabels(session, kind, hex, add, remove) {
    for (const id of [...add, ...remove]) {
      if (['TRASH', 'SPAM'].includes(id)) throw new GmailError(`Use trash_* or mark_*_spam to move mail to ${id === 'TRASH' ? 'Trash' : 'Spam'}.`, { code: 'bad_input' })
      if (['SENT', 'DRAFT'].includes(id)) throw new GmailError(`${id} can't be added or removed.`, { code: 'bad_input' })
    }
    const plan = { addFlags: [], removeFlags: [], addLabels: [], removeLabels: [] }
    const place = (id, adding) => {
      if (id === 'UNREAD') (adding ? plan.removeFlags : plan.addFlags).push('\\Seen')
      else if (id === 'STARRED') (adding ? plan.addFlags : plan.removeFlags).push('\\Flagged')
      else if (SYSTEM_LABELS[id]) (adding ? plan.addLabels : plan.removeLabels).push(quote(SYSTEM_LABELS[id]))
      else (adding ? plan.addLabels : plan.removeLabels).push(quote(this.userLabel(session, id).raw))
    }
    add.forEach((id) => place(id, true))
    remove.forEach((id) => place(id, false))
    const { uids } = await this.locate(session, kind, hex, ['all'])
    const set = uids.join(',')
    if (plan.addFlags.length) await session.conn.command('UID STORE', set, '+FLAGS.SILENT', `(${plan.addFlags.join(' ')})`)
    if (plan.removeFlags.length) await session.conn.command('UID STORE', set, '-FLAGS.SILENT', `(${plan.removeFlags.join(' ')})`)
    if (plan.addLabels.length) await session.conn.command('UID STORE', set, '+X-GM-LABELS.SILENT', `(${plan.addLabels.join(' ')})`)
    if (plan.removeLabels.length) await session.conn.command('UID STORE', set, '-X-GM-LABELS.SILENT', `(${plan.removeLabels.join(' ')})`)
    return uids
  }

  /** Moves a thread or message from the first of `fromRoles` that has it to `toRole`. */
  async move(session, kind, hex, fromRoles, toRole) {
    const { uids } = await this.locate(session, kind, hex, fromRoles)
    const target = session.box(toRole)
    await session.conn.command('UID MOVE', uids.join(','), quote(target.raw))
    return toRole === 'inbox' ? { note: 'Moved back to the inbox.' } : {}
  }

  async draftMime(account, session, args) {
    if (attachmentBytes(args.attachments ?? []) > MAX_BYTES) {
      throw new GmailError('The attachments add up to more than 25 MB, which is more than Gmail sends. Share big files with a Drive link instead.', { code: 'too_big' })
    }
    let inReplyTo
    let references
    let subject = args.subject ?? ''
    if (args.replyToMessageId) {
      const { uids } = await this.locate(session, 'X-GM-MSGID', args.replyToMessageId, ['all'])
      const [original] = await session.fetch(uids.slice(0, 1), SUMMARY)
      const parsed = parseMessage(bodyOf(original))
      const parent = header(parsed, 'Message-ID')
      if (parent) {
        inReplyTo = parent
        references = [header(parsed, 'References'), parent].filter(Boolean).join(' ')
      }
      if (!subject) subject = reSubject(header(parsed, 'Subject'))
    }
    return buildMime({
      from: account.email,
      to: args.to,
      cc: args.cc,
      bcc: args.bcc,
      subject,
      text: args.body ?? '',
      html: args.htmlBody,
      attachments: args.attachments ?? [],
      inReplyTo,
      references,
      boundary: this.composer.boundary
    })
  }

  async saveDraft(account, session, mime) {
    const box = session.box('drafts')
    const res = await session.conn.command('APPEND', quote(box.raw), '(\\Draft \\Seen)', { literal: Buffer.from(mime, 'utf8') })
    const uid = /APPENDUID \d+ (\d+)/i.exec(res.text)?.[1]
    session.selected = undefined
    await session.select('drafts')
    const uids = uid ? [Number(uid)] : (await session.search('ALL')).slice(-1)
    const [fetched] = await session.fetch(uids, SUMMARY)
    return this.draft(account, fetched, 'MINIMAL')
  }

  /** Sends a built message through SMTP and finds the sent copy, for its ids. */
  async sendRaw(account, mime) {
    let message = mime
    const headEnd = message.indexOf('\r\n\r\n')
    const head = message.slice(0, headEnd)
    let messageId = header({ headers: readHeaders(head) }, 'Message-ID')
    if (!messageId) {
      const domain = account.email.split('@')[1] || 'mousse.local'
      messageId = `<mousse.${randomBytes(12).toString('hex')}@${domain}>`
      message = `Message-ID: ${messageId}\r\n${message}`
    }
    if (!/^From:/im.test(head)) message = `From: ${account.email}\r\n${message}`
    const headers = readHeaders(message.slice(0, message.indexOf('\r\n\r\n')))
    const recipients = [...new Set(['To', 'Cc', 'Bcc'].flatMap((name) => addressesOf(header({ headers }, name))).map((a) => a.toLowerCase()))]
    if (!recipients.length) throw new GmailError('Add at least one recipient in to, cc or bcc.', { code: 'bad_input' })
    message = withoutBcc(message)
    try {
      await sendMail({ ...this.smtp, user: account.email, password: account.appPassword ?? '', from: account.email, recipients, data: message })
    } catch (err) {
      throw explainMailError(err, account.email, this.smtp.host)
    }
    // Gmail files the sent copy a moment later; look it up by Message-ID to return Gmail's ids.
    for (let attempt = 0; attempt < 3; attempt++) {
      const found = await this.withSession(account, async (session) => {
        session.selected = undefined // select again so the new message is seen
        await session.select('all')
        // The draft being sent can carry the same Message-ID: only the sent copy counts.
        const uids = await session.search('X-GM-RAW', quote(`rfc822msgid:${messageId.replace(/[<>]/g, '')} -in:drafts`))
        if (!uids.length) return undefined
        const rows = await session.fetch(uids, '(UID X-GM-MSGID X-GM-THRID X-GM-LABELS FLAGS)')
        return rows.filter((f) => !labelIdsOf(f).includes('DRAFT')).at(-1)
      })
      if (found) {
        const threadId = toHex(found['X-GM-THRID'])
        return { id: toHex(found['X-GM-MSGID']), threadId, labelIds: labelIdsOf(found), viewUrl: this.viewUrl(account, threadId) }
      }
      await new Promise((resolve) => setTimeout(resolve, this.sentLookupDelayMs))
    }
    return { sent: true, messageIdHeader: messageId, note: "Sent. Gmail hadn't filed the sent copy yet, so its id isn't known." }
  }
}

/** Drops every Bcc header (folded lines too) from the header block only: SMTP carries Bcc in the envelope. */
export function withoutBcc(message) {
  const split = message.indexOf('\r\n\r\n')
  const head = split < 0 ? message : message.slice(0, split)
  const kept = []
  let dropping = false
  for (const line of head.split('\r\n')) {
    if (/^[ \t]/.test(line)) {
      if (!dropping) kept.push(line)
      continue
    }
    dropping = /^bcc\s*:/i.test(line)
    if (!dropping) kept.push(line)
  }
  return split < 0 ? kept.join('\r\n') : `${kept.join('\r\n')}${message.slice(split)}`
}

/** The send_message / reply / forward code of the Google path, with Gmail reads over IMAP and sending over SMTP. */
class ImapComposer extends GmailRest {
  constructor({ gmail, boundary }) {
    super({ boundary })
    this.gmail = gmail
  }

  async fetchOne(account, messageId, items) {
    return this.gmail.withSession(account, async (session) => {
      const { uids } = await this.gmail.locate(session, 'X-GM-MSGID', messageId, ['all', 'trash', 'spam'])
      const [fetched] = await session.fetch(uids.slice(0, 1), items)
      return { id: toHex(fetched['X-GM-MSGID']), threadId: toHex(fetched['X-GM-THRID']), labelIds: labelIdsOf(fetched), payload: parseMessage(bodyOf(fetched)) }
    })
  }

  metadata(account, messageId) {
    return this.fetchOne(account, messageId, SUMMARY)
  }

  fullMessage(account, messageId) {
    return this.fetchOne(account, messageId, FULL)
  }

  async attachmentData() {
    throw new GmailError('Attachment bodies come inline over IMAP.', { code: 'internal' })
  }

  /** Signatures live in Gmail's settings, which IMAP can't read: sends go without one. */
  async signature() {
    return ''
  }

  async lastMessageId(account, threadId) {
    return this.gmail.withSession(account, async (session) => {
      const { uids } = await this.gmail.locate(session, 'X-GM-THRID', threadId, ['all'])
      const fetched = (await session.fetch(uids, '(UID X-GM-MSGID X-GM-LABELS FLAGS)')).filter((f) => !labelIdsOf(f).includes('DRAFT'))
      if (!fetched.length) throw new GmailError(`Thread ${threadId} has no messages to reply to.`, { code: 'bad_input' })
      return toHex(fetched[fetched.length - 1]['X-GM-MSGID'])
    })
  }

  async send(account, mime) {
    return this.gmail.sendRaw(account, mime)
  }

  async sendMessage(account, args) {
    return withSignatureNote(args, await super.sendMessage(account, args))
  }

  async reply(account, args) {
    return withSignatureNote(args, await super.reply(account, args))
  }

  async forward(account, args) {
    return withSignatureNote(args, await super.forward(account, args))
  }

  async sendDraft(account, draftId) {
    const draft = await this.gmail.withSession(account, async (session) => {
      const { uids } = await this.gmail.locate(session, 'X-GM-MSGID', draftId, ['drafts'])
      const [fetched] = await session.fetch(uids.slice(0, 1), FULL)
      return fetched
    })
    const sent = await this.gmail.sendRaw(account, Buffer.from(bodyOf(draft)).toString('utf8').replace(/\r?\n/g, '\r\n'))
    await this.gmail.withSession(account, async (session) => {
      await session.select('drafts')
      await session.conn.command('UID STORE', String(draft.UID), '+FLAGS.SILENT', '(\\Deleted)')
      await session.conn.command('UID EXPUNGE', String(draft.UID))
    })
    return sent
  }
}

function withSignatureNote(args, result) {
  if (!args.includeSignature) return result
  const note = "Sent without a signature: app-password accounts can't read Gmail's signature."
  return { ...result, note: result.note ? `${result.note} ${note}` : note }
}
