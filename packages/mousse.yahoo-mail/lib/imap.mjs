// A small IMAP4rev1 client over TLS (node:tls), enough for Yahoo Mail: one command at a time, literals both ways, and a
// parser for the response grammar (atoms, quoted strings, literals, lists, NIL). No dependencies.
import net from 'node:net'
import tls from 'node:tls'

export const IMAP_TIMEOUT_MS = 60_000

export class ImapError extends Error {
  constructor(message, { status, code, text, network = false } = {}) {
    super(message)
    this.name = 'ImapError'
    this.status = status // NO, BAD, BYE
    this.code = code // response code such as AUTHENTICATIONFAILED
    this.text = text
    this.network = network
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Finds the end of one response (a line plus any literals it announces). Returns the index just past its final CRLF,
 * or -1 when more bytes are needed.
 */
export function responseEnd(buf, from = 0) {
  return scanResponse(buf, from).end
}

/** Like responseEnd, plus `need`: how many bytes the buffer must hold before a new scan can succeed. */
export function scanResponse(buf, from = 0) {
  let pos = from
  for (;;) {
    const crlf = buf.indexOf('\r\n', pos, 'latin1')
    if (crlf < 0) return { end: -1, need: buf.length + 1 }
    const literal = /\{(\d+)\+?\}$/.exec(buf.toString('latin1', Math.max(pos, crlf - 24), crlf))
    if (!literal) return { end: crlf + 2 }
    const next = crlf + 2 + Number(literal[1])
    if (next > buf.length) return { end: -1, need: next + 2 }
    pos = next
  }
}

const SPECIAL = new Set([0x20, 0x28, 0x29, 0x7b, 0x22, 0x0d, 0x0a]) // SP ( ) { " CR LF

/** Parses one response's bytes (without the final CRLF) into tokens: strings, Buffers (literals), arrays, null. */
export function parseTokens(buf) {
  let pos = 0
  const parseList = (closing) => {
    const out = []
    while (pos < buf.length) {
      const c = buf[pos]
      if (c === 0x20) {
        pos++
        continue
      }
      if (closing && c === 0x29) {
        pos++
        return out
      }
      if (c === 0x28) {
        pos++
        out.push(parseList(true))
        continue
      }
      if (c === 0x22) {
        pos++
        let value = ''
        while (pos < buf.length && buf[pos] !== 0x22) {
          if (buf[pos] === 0x5c && pos + 1 < buf.length) pos++
          value += String.fromCharCode(buf[pos])
          pos++
        }
        pos++
        out.push(Buffer.from(value, 'latin1').toString('utf8'))
        continue
      }
      if (c === 0x7b) {
        const close = buf.indexOf(0x7d, pos)
        const size = Number(buf.toString('latin1', pos + 1, close).replace('+', ''))
        const start = close + 3 // }\r\n
        out.push(buf.subarray(start, start + size))
        pos = start + size
        continue
      }
      if (c === 0x0d || c === 0x0a) {
        pos++
        continue
      }
      // Atom. Brackets may hold spaces and parentheses: BODY[HEADER.FIELDS (FROM TO)]<0>
      const start = pos
      let depth = 0
      while (pos < buf.length) {
        const ch = buf[pos]
        // Only section specs (BODY[...], BINARY[...]) may hold spaces and parentheses inside brackets.
        if (ch === 0x5b && (depth > 0 || /^(BODY|BINARY)(\.PEEK)?$/i.test(buf.toString('latin1', start, pos)))) depth++
        else if (ch === 0x5d && depth > 0) depth--
        else if (depth === 0 && (SPECIAL.has(ch) || (closing && ch === 0x29))) break
        pos++
      }
      const atom = buf.toString('utf8', start, pos)
      out.push(atom === 'NIL' ? null : atom)
    }
    return out
  }
  return parseList(false)
}

/** A FETCH attribute list as an object with upper-case keys. */
export function fetchObject(list) {
  const out = {}
  for (let i = 0; i + 1 < list.length; i += 2) {
    const key = String(list[i]).toUpperCase()
    out[key.replace(/<\d+>$/, '')] = list[i + 1]
  }
  return out
}

/** Quotes a string for a command (as a quoted string, or as a literal when it has bytes quoting can't carry). */
export function quote(value) {
  const text = String(value)
  if (/[\r\n\0]/.test(text) || /[^\x01-\x7f]/.test(text)) return { literal: Buffer.from(text, 'utf8') }
  return `"${text.replace(/["\\]/g, '\\$&')}"`
}

// Modified UTF-7 (RFC 3501 5.1.3) for mailbox and label names.
export function encodeMailbox(name) {
  return String(name).replace(/&/g, '&-').replace(/[^\x20-\x7e]+/g, (run) => {
    const utf16 = Buffer.alloc(run.length * 2)
    for (let i = 0; i < run.length; i++) utf16.writeUInt16BE(run.charCodeAt(i), i * 2)
    return `&${utf16.toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`
  })
}

export function decodeMailbox(name) {
  return String(name).replace(/&([^-]*)-/g, (_, b64) => {
    if (!b64) return '&'
    const bytes = Buffer.from(b64.replace(/,/g, '/'), 'base64')
    let out = ''
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i))
    return out
  })
}

// ---------------------------------------------------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------------------------------------------------

export class ImapConnection {
  /**
   * @param {{ host: string, port: number, secure?: boolean, timeoutMs?: number, servername?: string }} options
   * `secure: false` (plain TCP) exists for tests only; the server always passes `secure: true`.
   */
  constructor({ host, port, secure = true, timeoutMs = IMAP_TIMEOUT_MS }) {
    this.host = host
    this.port = port
    this.secure = secure
    this.timeoutMs = timeoutMs
    this.buffer = Buffer.alloc(0)
    this.pending = []
    this.pendingLength = 0
    this.need = 0
    this.waiters = []
    this.units = []
    this.tag = 0
    this.queue = Promise.resolve()
    this.closed = false
    this.capabilities = new Set()
  }

  async open() {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(new ImapError(err.message, { network: true }))
      this.socket = this.secure
        ? tls.connect({ host: this.host, port: this.port, servername: this.host }, resolve)
        : net.connect({ host: this.host, port: this.port }, resolve)
      this.socket.once('error', onError)
      this.socket.setTimeout(this.timeoutMs, () => this.socket.destroy(new Error(`no answer from ${this.host} in ${Math.round(this.timeoutMs / 1000)} seconds`)))
    })
    this.socket.setNoDelay?.(true)
    this.socket.on('data', (chunk) => this.onData(chunk))
    this.socket.on('error', (err) => this.fail(err))
    this.socket.on('close', () => this.fail(new Error('the connection closed')))
    const greeting = await this.nextUnit()
    this.socket.setTimeout(0)
    const text = greeting.toString('utf8')
    if (/^\* BYE/i.test(text)) throw new ImapError(text.replace(/^\* BYE\s*/i, ''), { status: 'BYE', text })
  }

  onData(chunk) {
    // Join chunks only once enough bytes are there, so a large literal isn't copied again on every chunk.
    this.pending.push(chunk)
    this.pendingLength += chunk.length
    if (this.buffer.length + this.pendingLength < this.need) return
    this.buffer = Buffer.concat([this.buffer, ...this.pending])
    this.pending = []
    this.pendingLength = 0
    for (;;) {
      const { end, need } = scanResponse(this.buffer)
      if (end < 0) {
        this.need = need
        break
      }
      this.need = 0
      const unit = this.buffer.subarray(0, end - 2)
      this.buffer = this.buffer.subarray(end)
      const waiter = this.waiters.shift()
      if (waiter) waiter.resolve(unit)
      else this.units.push(unit)
    }
  }

  fail(err) {
    if (!this.error) {
      // A "* BYE <reason>" before the close says why (Yahoo uses it for throttling and outages).
      this.error = this.byeText
        ? new ImapError(this.byeText, { status: 'BYE', text: this.byeText })
        : new ImapError(err?.message ?? String(err), { network: true })
    }
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter.reject(this.error)
  }

  nextUnit() {
    if (this.units.length) return Promise.resolve(this.units.shift())
    if (this.closed) return Promise.reject(this.error ?? new ImapError('the connection closed', { network: true }))
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }

  write(data) {
    if (this.closed) throw this.error ?? new ImapError('the connection closed', { network: true })
    this.socket.write(data)
  }

  /**
   * Runs one command. `parts` are strings and { literal: Buffer } pieces joined with spaces.
   * Resolves to { untagged: Array<Array<token>>, text } on OK; rejects with ImapError on NO/BAD.
   */
  command(...parts) {
    const run = this.queue.then(async () => {
      // Time out only while waiting on an answer; an idle pooled connection is closed by its owner.
      this.socket.setTimeout(this.timeoutMs)
      try {
        return await this.run(parts)
      } finally {
        if (!this.closed) this.socket.setTimeout(0)
      }
    })
    this.queue = run.catch(() => {})
    return run
  }

  async run(parts) {
    const tag = `M${++this.tag}`
    const pieces = parts.flat().map((p) => (typeof p === 'object' && p?.literal ? p : String(p)))
    // Send up to each literal, wait for the continuation, then send the literal's bytes.
    let line = `${tag} `
    const untagged = []
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]
      const sep = i === pieces.length - 1 ? '' : ' '
      if (typeof piece === 'string') {
        line += piece + sep
        continue
      }
      this.write(`${line}{${piece.literal.length}}\r\n`)
      for (;;) {
        const unit = await this.nextUnit()
        if (unit[0] === 0x2b) break // "+"
        if (unit.toString('latin1', 0, tag.length + 1) === `${tag} `) throw tagged(unit, tag)
        untagged.push(unit)
      }
      this.write(piece.literal)
      line = sep
    }
    this.write(`${line}\r\n`)
    for (;;) {
      const unit = await this.nextUnit()
      if (unit.toString('latin1', 0, tag.length + 1) === `${tag} `) {
        const result = tagged(unit, tag)
        if (result instanceof ImapError) throw result
        return {
          untagged: untagged.map((u) => parseTokens(u.subarray(2))),
          // Untagged status lines as text: MOVE reports the new UIDs in one ("* OK [COPYUID ...]").
          status: untagged.filter((u) => /^\* (OK|NO|BAD)/i.test(u.toString('latin1', 0, 6))).map((u) => u.toString('utf8', 2)),
          text: result.text,
          code: result.code
        }
      }
      if (unit[0] === 0x2a) {
        if (/^\* BYE/i.test(unit.toString('latin1', 0, 5)) && !/LOGOUT/i.test(unit.toString('latin1'))) this.byeText = unit.toString('utf8', 6)
        untagged.push(unit)
      }
    }
  }

  async login(user, password) {
    const res = await this.command('LOGIN', quote(user), quote(password))
    const caps = /\[CAPABILITY ([^\]]+)\]/i.exec(res.text)?.[1]
    if (caps) this.capabilities = new Set(caps.toUpperCase().split(' '))
    return res
  }

  close() {
    if (this.closed) return
    this.fail(new Error('the connection was closed'))
    try {
      this.socket.write(`M${++this.tag} LOGOUT\r\n`)
      this.socket.end()
    } catch {
      // already gone
    }
    setTimeout(() => this.socket.destroy(), 1000).unref?.()
  }
}

function tagged(unit, tag) {
  const text = unit.toString('utf8', tag.length + 1)
  const match = /^(OK|NO|BAD)\s*(?:\[([^\]\s]+)[^\]]*\])?\s*(.*)$/is.exec(text)
  const status = match?.[1]?.toUpperCase() ?? 'BAD'
  const code = match?.[2]?.toUpperCase()
  const rest = match?.[3] ?? text
  if (status === 'OK') return { text, code }
  return new ImapError(rest || text, { status, code, text })
}
