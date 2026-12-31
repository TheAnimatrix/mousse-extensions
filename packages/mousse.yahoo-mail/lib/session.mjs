// One signed-in IMAP connection to Yahoo Mail, and the pool that keeps them per account.
import { platform } from 'node:os'
import { appPasswordRefused, explainMailError, YahooError } from './errors.mjs'
import { decodeMailbox, fetchObject, ImapConnection, ImapError, quote } from './imap.mjs'

export const VERSION = '1.0.0'
export const IMAP = { host: 'imap.mail.yahoo.com', port: 993, secure: true }
const IDLE_MS = 120_000
/** A connection unused for this long is tried with NOOP first, so a call doesn't fail on one Yahoo has dropped. */
const STALE_MS = 25_000
/** Someone is looking at the dialog while an account is checked: give up sooner than a tool call does. */
const CHECK_TIMEOUT_MS = 15_000
/** Yahoo locks an account out for an hour or more after repeated refused sign-ins, so a refused one is remembered. */
const REFUSED_MS = 10 * 60_000
const FOLDERS_MS = 60_000
/** More connections for reading many folders at once. */
const HELPERS = 2

const asString = (value) => (Buffer.isBuffer(value) ? value.toString('utf8') : value == null ? '' : String(value))
const list = (value) => (Array.isArray(value) ? value : value == null || value === '' ? [] : [value])

const ROLE_FLAGS = { '\\all': 'all', '\\archive': 'archive', '\\drafts': 'drafts', '\\junk': 'spam', '\\sent': 'sent', '\\trash': 'trash' }
/** Yahoo's names, for a server that doesn't mark its special folders. */
const ROLE_NAMES = { inbox: 'inbox', archive: 'archive', draft: 'drafts', drafts: 'drafts', bulk: 'spam', 'bulk mail': 'spam', spam: 'spam', sent: 'sent', trash: 'trash' }

class Session {
  constructor(conn) {
    this.conn = conn
    this.selected = undefined
    this.usedAt = Date.now()
  }

  async loadFolders() {
    const status = ['LIST-STATUS', 'SPECIAL-USE'].every((c) => this.conn.capabilities.has(c))
    const res = await this.conn.command('LIST', '""', '"*"', ...(status ? ['RETURN (SPECIAL-USE STATUS (MESSAGES UNSEEN))'] : []))
    const folders = []
    for (const tokens of res.untagged) {
      const kind = String(tokens[0]).toUpperCase()
      if (kind === 'LIST') {
        const flags = list(tokens[1]).map((f) => asString(f).toLowerCase())
        const raw = asString(tokens[3])
        const inbox = raw.toUpperCase() === 'INBOX'
        folders.push({ raw, name: inbox ? 'INBOX' : decodeMailbox(raw), role: inbox ? 'inbox' : flags.map((f) => ROLE_FLAGS[f]).find(Boolean), selectable: !flags.includes('\\noselect') && !flags.includes('\\nonexistent') })
      } else if (kind === 'STATUS') {
        const folder = folders.find((f) => f.raw === asString(tokens[1]))
        const counts = fetchObject(list(tokens[2]))
        if (folder && counts.MESSAGES !== undefined) folder.messages = Number(counts.MESSAGES)
        if (folder && counts.UNSEEN !== undefined) folder.unread = Number(counts.UNSEEN)
      }
    }
    for (const folder of folders) {
      const role = ROLE_NAMES[folder.raw.toLowerCase()]
      if (!folder.role && role && !folders.some((f) => f.role === role)) folder.role = role
    }
    return folders
  }

  /** `fresh` selects again even when the folder is open: Yahoo doesn't report changes made elsewhere until then. */
  async select(folder, { fresh = false } = {}) {
    if (this.selected === folder.raw && !fresh) return
    this.selected = undefined // a failed SELECT leaves nothing selected
    await this.conn.command('SELECT', quote(folder.raw))
    this.selected = folder.raw
  }

  /** UIDs, lowest first. Yahoo answers with at most the 1,000 newest matches, and doesn't say when it left some out. */
  async search(...keys) {
    const res = await this.conn.command('UID SEARCH', ...keys)
    const uids = []
    for (const tokens of res.untagged) if (String(tokens[0]).toUpperCase() === 'SEARCH') uids.push(...tokens.slice(1).map(Number).filter(Boolean))
    return uids.sort((a, b) => a - b)
  }

  async fetch(uids, items) {
    const out = new Map()
    for (let i = 0; i < uids.length; i += 300) {
      const batch = uids.slice(i, i + 300)
      const asked = new Set(batch.map(String))
      const res = await this.conn.command('UID FETCH', batch.join(','), items)
      for (const tokens of res.untagged) {
        if (String(tokens[1]).toUpperCase() !== 'FETCH' || !Array.isArray(tokens[2])) continue
        // Skip unsolicited updates (flag changes from elsewhere): only the UIDs asked for, each once.
        const row = fetchObject(tokens[2])
        if (asked.has(String(row.UID)) && !out.has(String(row.UID))) out.set(String(row.UID), row)
      }
    }
    return [...out.values()].sort((a, b) => Number(a.UID) - Number(b.UID))
  }
}

export class SessionPool {
  constructor({ imap = IMAP, idleMs = IDLE_MS, staleMs = STALE_MS, timeoutMs } = {}) {
    this.imap = imap
    this.idleMs = idleMs
    this.staleMs = staleMs
    this.timeoutMs = timeoutMs
    this.entries = new Map() // account key → { chain, main, helpers, folders, foldersAt, places, refused, timer }
  }

  async connect(account, timeoutMs = this.timeoutMs) {
    const conn = new ImapConnection({ ...this.imap, ...(timeoutMs ? { timeoutMs } : {}) })
    try {
      await conn.open()
      await conn.login(account.email, account.appPassword ?? '')
      if (!conn.capabilities.size) {
        const res = await conn.command('CAPABILITY')
        conn.capabilities = new Set(res.untagged.filter((t) => String(t[0]).toUpperCase() === 'CAPABILITY').flatMap((t) => t.slice(1).map((c) => String(c).toUpperCase())))
      }
      // Yahoo asks mail programs to say what they are. A refusal changes nothing.
      if (conn.capabilities.has('ID')) await conn.command(`ID ("name" "Mousse" "version" "${VERSION}" "vendor" "Mousse" "os" "${platform()}")`).catch((err) => { if (err?.network) throw err })
      return new Session(conn)
    } catch (err) {
      conn.close()
      throw explainMailError(err, account.email, this.imap.host)
    }
  }

  /** Signs in once with this account and lets go; throws a YahooError when it doesn't work. Never uses a remembered refusal. */
  async check(account) {
    const session = await this.connect(account, this.timeoutMs ?? CHECK_TIMEOUT_MS)
    session.conn.close()
  }

  entry(account) {
    let entry = this.entries.get(account.key)
    if (!entry) {
      entry = { chain: Promise.resolve(), helpers: [], places: new Map() }
      this.entries.set(account.key, entry)
    }
    return entry
  }

  /** `session` while it still works, or a new one. A helper's refused sign-in may only mean "too many connections". */
  async live(account, entry, session, { helper = false } = {}) {
    if (session && !session.conn.closed && Date.now() - session.usedAt > this.staleMs) {
      await session.conn.command('NOOP').catch(() => session.conn.close())
    }
    if (session && !session.conn.closed) return session
    if (entry.refused && Date.now() < entry.refused.until) throw entry.refused.error
    try {
      return await this.connect(account)
    } catch (err) {
      if (err.code === 'app_password_refused' && !helper) entry.refused = { until: Date.now() + REFUSED_MS, error: err }
      throw err
    }
  }

  /** Runs `fn(mailbox)` on the account's main connection, one call at a time per account. */
  run(account, fn) {
    if (!account.appPassword) return Promise.reject(appPasswordRefused(account.email))
    const entry = this.entry(account)
    const run = entry.chain.then(async () => {
      clearTimeout(entry.timer)
      try {
        entry.main = await this.live(account, entry, entry.main)
        return await fn(new Mailbox(this, account, entry))
      } catch (err) {
        throw explainMailError(err, account.email, this.imap.host)
      } finally {
        for (const session of [entry.main, ...entry.helpers]) if (session) session.usedAt = Date.now()
        entry.timer = setTimeout(() => this.drop(entry), this.idleMs)
        entry.timer.unref?.()
      }
    })
    entry.chain = run.catch(() => {})
    return run
  }

  drop(entry) {
    clearTimeout(entry.timer)
    entry.main?.conn.close()
    for (const helper of entry.helpers) helper.conn.close()
    entry.main = undefined
    entry.helpers = []
  }

  close() {
    for (const entry of this.entries.values()) this.drop(entry)
    this.entries.clear()
  }
}

/** One account's mail during one call. */
export class Mailbox {
  constructor(pool, account, entry) {
    this.pool = pool
    this.account = account
    this.entry = entry
    this.session = entry.main
  }

  async folders({ fresh = false } = {}) {
    if (fresh || !this.entry.folders || Date.now() - this.entry.foldersAt > FOLDERS_MS) {
      this.entry.folders = await this.session.loadFolders()
      this.entry.foldersAt = Date.now()
    }
    return this.entry.folders
  }

  /** Counts change with every move, draft and folder change made here. */
  foldersChanged() {
    this.entry.folders = undefined
  }

  /** Where a message was last seen: { raw, uid }. A hint, checked before use. */
  remember(id, folder, uid) {
    const { places } = this.entry
    places.delete(id)
    places.set(id, { raw: folder.raw, uid: Number(uid) })
    if (places.size > 5000) places.delete(places.keys().next().value)
  }

  placeOf(id) {
    return this.entry.places.get(id)
  }

  /**
   * Runs `work(session, folder)` for each folder, in order; with many folders, on a few connections at once.
   * Stops starting folders at `deadline`. One folder's failure doesn't stop the others.
   * @returns {{ results: Array, skipped: Array<{ folder, error? }> }} results in folder order
   */
  async scan(folders, work, { deadline = Infinity, stop = () => false } = {}) {
    const queue = folders.map((folder, index) => ({ folder, index }))
    const results = []
    const skipped = []
    const worker = async (session) => {
      while (queue.length) {
        if (stop() || session.conn.closed) return
        if (Date.now() > deadline) return
        const { folder, index } = queue.shift()
        try {
          results.push({ index, value: await work(session, folder) })
        } catch (err) {
          if (err instanceof YahooError) throw err
          if (!(err instanceof ImapError)) throw err
          if (err.network && session === this.session) throw err
          if (err.network) queue.unshift({ folder, index }) // a helper's connection dropped: another one takes over
          else skipped.push({ folder, error: explainMailError(err, this.account.email, this.pool.imap.host).message })
        }
      }
    }
    const extra = folders.length > 4 ? HELPERS : 0
    const helpers = Array.from({ length: extra }, async (_, i) => {
      let session
      try {
        session = await this.pool.live(this.account, this.entry, this.entry.helpers[i], { helper: true })
      } catch {
        return // the main connection does the work alone
      }
      this.entry.helpers[i] = session
      await worker(session)
    })
    try {
      await worker(this.session)
    } finally {
      await Promise.allSettled(helpers)
      this.entry.helpers = this.entry.helpers.filter((h) => h && !h.conn.closed)
    }
    await Promise.all(helpers) // passes on what stopped one
    if (!stop()) {
      if (Date.now() <= deadline) await worker(this.session) // what a dropped helper gave back
      skipped.push(...queue.map(({ folder }) => ({ folder })))
    }
    return { results: results.sort((a, b) => a.index - b.index).map((r) => r.value), skipped }
  }
}
