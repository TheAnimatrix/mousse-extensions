// Local stand-ins for imap.gmail.com and smtp.gmail.com over plain TCP, with a tiny Gmail-like store:
// X-GM-MSGID / X-GM-THRID / X-GM-LABELS, a few X-GM-RAW operators, special-use folders, MOVE, APPEND, UIDPLUS.
// Tests point the server at these with `secure: false`; nothing here talks to Google.
import net from 'node:net'
import { parseTokens, responseEnd } from '../lib/imap.mjs'
import { parseMessage, readHeaders } from '../lib/mime-parse.mjs'

const BOXES = [
  { name: 'INBOX', flags: ['\\HasNoChildren'] },
  { name: '[Gmail]', flags: ['\\HasChildren', '\\Noselect'] },
  { name: '[Gmail]/All Mail', flags: ['\\All', '\\HasNoChildren'], role: 'all' },
  { name: '[Gmail]/Drafts', flags: ['\\Drafts', '\\HasNoChildren'], role: 'drafts' },
  { name: '[Gmail]/Sent Mail', flags: ['\\Sent', '\\HasNoChildren'], role: 'sent' },
  { name: '[Gmail]/Spam', flags: ['\\Junk', '\\HasNoChildren'], role: 'spam' },
  { name: '[Gmail]/Trash', flags: ['\\Trash', '\\HasNoChildren'], role: 'trash' },
  { name: '[Gmail]/Starred', flags: ['\\Flagged', '\\HasNoChildren'], role: 'flagged' }
]

export function message({ from = 'alice@example.com', to = 'me@example.com', subject = 'Hello', body = 'Hi', date = 'Tue, 8 Dec 2026 10:00:00 +0000', messageId, inReplyTo, extraHeaders = [] }) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
    ...extraHeaders,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    body,
    ''
  ].join('\r\n')
}

export class MailStore {
  constructor({ user = 'app@example.com', password = 'abcdabcdabcdabcd' } = {}) {
    this.user = user
    this.password = password
    this.messages = []
    this.userLabels = ['Work', 'Café']
    this.nextUid = 100
    this.nextId = 0x18c0000000000000n
    this.sent = []
    this.commands = []
  }

  add({ raw, labels = ['\\Inbox'], flags = [], location = 'all', thread, date = new Date('2026-12-08T10:00:00Z') }) {
    const headers = readHeaders(raw.slice(0, raw.indexOf('\r\n\r\n')))
    const get = (n) => headers.find((h) => h.name.toLowerCase() === n)?.value
    const parentId = get('in-reply-to')
    const parent = parentId && this.messages.find((m) => m.messageIdHeader === parentId)
    const msgid = (this.nextId += 0x10n)
    const m = {
      uid: this.nextUid++,
      msgid,
      thrid: thread ?? parent?.thrid ?? msgid,
      labels: new Set(labels),
      flags: new Set(flags),
      location,
      raw,
      date,
      messageIdHeader: get('message-id')
    }
    this.messages.push(m)
    return m
  }

  inBox(name) {
    const box = BOXES.find((b) => b.name === name)
    const role = box?.role
    return this.messages.filter((m) => {
      if (role === 'trash') return m.location === 'trash'
      if (role === 'spam') return m.location === 'spam'
      if (m.location !== 'all') return false
      if (role === 'all') return true
      if (role === 'drafts') return m.labels.has('\\Draft')
      if (role === 'sent') return m.labels.has('\\Sent')
      if (role === 'flagged') return m.flags.has('\\Flagged')
      if (name === 'INBOX') return m.labels.has('\\Inbox')
      return m.labels.has(name)
    })
  }

  matches(m, query) {
    const terms = query.match(/\S+:"[^"]*"|\S+/g) ?? []
    const text = m.raw.toLowerCase()
    const headers = readHeaders(m.raw.slice(0, m.raw.indexOf('\r\n\r\n')))
    const get = (n) => (headers.find((h) => h.name.toLowerCase() === n)?.value ?? '').toLowerCase()
    return terms.every((raw) => {
      const negate = raw.startsWith('-')
      const term = negate ? raw.slice(1) : raw
      return negate !== this.matchTerm(m, term, text, get)
    })
  }

  matchTerm(m, term, text, get) {
    {
      const [op, ...rest] = term.split(':')
      const value = rest.join(':').replace(/^"|"$/g, '').toLowerCase()
      if (!rest.length) return text.includes(term.toLowerCase())
      if (op === 'from') return get('from').includes(value)
      if (op === 'to') return get('to').includes(value)
      if (op === 'subject') return get('subject').includes(value)
      if (op === 'is' && value === 'unread') return !m.flags.has('\\Seen')
      if (op === 'is' && value === 'starred') return m.flags.has('\\Flagged')
      if (op === 'label') return m.labels.has(value) || [...m.labels].some((l) => l.toLowerCase() === value)
      if (op === 'rfc822msgid') return get('message-id').replace(/[<>]/g, '') === value
      if (op === 'in' && value === 'drafts') return m.labels.has('\\Draft')
      return text.includes(term.toLowerCase())
    }
  }
}

const q = (s) => `"${String(s).replace(/["\\]/g, '\\$&')}"`
const imapDate = (d) => {
  const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getUTCDate())}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`
}
const decodeLabel = (label) => (label === 'Caf&AOk-' ? 'Café' : label)
const encodeLabel = (label) => (label === 'Café' ? 'Caf&AOk-' : label)

/** `stores`: one MailStore, or several (one per login) to check that accounts stay apart. */
export async function startFakeImap(stores, { imapDisabled = false, greeting = '* OK Gimap ready', byeOn } = {}) {
  const all = Array.isArray(stores) ? stores : [stores]
  const server = track(net.createServer((socket) => {
    let store = all[0]
    let buffer = Buffer.alloc(0)
    let acked = 0
    let selected
    let loggedIn = false
    socket.setNoDelay(true)
    const send = (line) => socket.write(typeof line === 'string' ? `${line}\r\n` : line)
    send(greeting)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        // Ask for each literal the client announces.
        const crlf = buffer.indexOf('\r\n', acked)
        if (crlf >= 0) {
          const literal = /\{(\d+)\}$/.exec(buffer.toString('latin1', Math.max(0, crlf - 20), crlf))
          if (literal && buffer.length === crlf + 2) {
            acked = crlf + 2
            send('+ go ahead')
            return
          }
        }
        const end = responseEnd(buffer)
        if (end < 0) return
        const unit = buffer.subarray(0, end - 2)
        buffer = buffer.subarray(end)
        acked = 0
        handle(parseTokens(unit))
      }
    })
    socket.on('error', () => {})

    const handle = (tokens) => {
      const [tag, rawCommand, ...rest] = tokens
      let command = String(rawCommand).toUpperCase()
      let args = rest
      let uidMode = false
      if (command === 'UID') {
        uidMode = true
        command = String(args[0]).toUpperCase()
        args = args.slice(1)
      }
      store.commands.push([command, ...args.map((a) => (Buffer.isBuffer(a) ? a.toString('utf8') : a))])
      const ok = (text = 'Success') => send(`${tag} OK ${text}`)
      const no = (text) => send(`${tag} NO ${text}`)
      if (command === 'LOGOUT') {
        send('* BYE LOGOUT Requested')
        ok()
        return socket.end()
      }
      if (command === 'LOGIN') {
        if (imapDisabled) return no('[ALERT] Your account is not enabled for IMAP use. Please visit your Gmail settings page and enable your account for IMAP access. (Failure)')
        store = all.find((s) => s.user === args[0]) ?? all[0]
        if (args[0] !== store.user || args[1] !== store.password) return no('[AUTHENTICATIONFAILED] Invalid credentials (Failure)')
        loggedIn = true
        return ok(`[CAPABILITY IMAP4rev1 UIDPLUS MOVE X-GM-EXT-1] ${store.user} authenticated (Success)`)
      }
      if (!loggedIn) return send(`${tag} BAD not logged in`)
      if (byeOn === command) {
        send('* BYE [UNAVAILABLE] Temporary System Problem')
        return socket.end()
      }
      if (command === 'NOOP') return ok()
      if (command === 'LIST') {
        for (const box of BOXES) send(`* LIST (${box.flags.join(' ')}) "/" ${q(box.name)}`)
        for (const label of store.userLabels) send(`* LIST (\\HasNoChildren) "/" ${q(encodeLabel(label))}`)
        return ok()
      }
      if (command === 'SELECT' || command === 'EXAMINE') {
        const name = decodeLabel(String(args[0]))
        if (!BOXES.some((b) => b.name === name) && !store.userLabels.includes(name)) return no('[NONEXISTENT] Unknown Mailbox')
        selected = name
        send(`* ${store.inBox(name).length} EXISTS`)
        return ok('[READ-WRITE] Success')
      }
      if (command === 'CREATE') {
        store.userLabels.push(decodeLabel(String(args[0])))
        return ok()
      }
      if (command === 'RENAME') {
        const from = decodeLabel(String(args[0]))
        const to = decodeLabel(String(args[1]))
        store.userLabels = store.userLabels.map((l) => (l === from ? to : l))
        for (const m of store.messages) if (m.labels.delete(from)) m.labels.add(to)
        return ok()
      }
      if (command === 'APPEND') {
        const box = String(args[0])
        const flags = Array.isArray(args[1]) ? args[1] : []
        const raw = args.find((a) => Buffer.isBuffer(a)).toString('utf8')
        const isDraft = box === '[Gmail]/Drafts'
        const m = store.add({ raw, labels: isDraft ? ['\\Draft'] : [], flags: flags.filter((f) => f !== '\\Draft') })
        if (flags.includes('\\Draft')) m.flags.add('\\Draft')
        return ok(`[APPENDUID 1 ${m.uid}] (Success)`)
      }
      if (!selected) return send(`${tag} BAD no mailbox selected`)
      const inView = () => store.inBox(selected)
      const pick = (set) => {
        const wanted = new Set(String(set).split(',').map(Number))
        return inView().filter((m) => wanted.has(m.uid))
      }
      if (command === 'SEARCH') {
        let list = inView()
        let i = 0
        while (i < args.length) {
          const key = String(args[i]).toUpperCase()
          if (key === 'CHARSET') i += 2
          else if (key === 'ALL') i += 1
          else if (key === 'X-GM-RAW') {
            const query = Buffer.isBuffer(args[i + 1]) ? args[i + 1].toString('utf8') : String(args[i + 1])
            list = list.filter((m) => store.matches(m, query))
            i += 2
          } else if (key === 'X-GM-THRID') {
            list = list.filter((m) => m.thrid === BigInt(args[i + 1]))
            i += 2
          } else if (key === 'X-GM-MSGID') {
            list = list.filter((m) => m.msgid === BigInt(args[i + 1]))
            i += 2
          } else return send(`${tag} BAD unsupported search ${key}`)
        }
        send(`* SEARCH${list.map((m) => ` ${m.uid}`).join('')}`)
        return ok('SEARCH completed (Success)')
      }
      if (command === 'FETCH') {
        const items = args[1]
        const wanted = (Array.isArray(items) ? items : [items]).map((i) => String(i).toUpperCase())
        inView().forEach((m, index) => {
          if (!pick(args[0]).includes(m)) return
          const parts = []
          const literals = []
          for (const item of wanted) {
            if (item === 'UID') parts.push(`UID ${m.uid}`)
            else if (item === 'X-GM-MSGID') parts.push(`X-GM-MSGID ${m.msgid}`)
            else if (item === 'X-GM-THRID') parts.push(`X-GM-THRID ${m.thrid}`)
            // Like Gmail: atoms go bare (even with "["), anything with spaces or quotes is quoted.
            else if (item === 'X-GM-LABELS') parts.push(`X-GM-LABELS (${[...m.labels].map((l) => (/^[\\\w\[\]&.-]+$/.test(encodeLabel(l)) ? encodeLabel(l) : q(encodeLabel(l)))).join(' ')})`)
            else if (item === 'FLAGS') parts.push(`FLAGS (${[...m.flags].join(' ')})`)
            else if (item === 'INTERNALDATE') parts.push(`INTERNALDATE "${imapDate(m.date)}"`)
            else if (item === 'RFC822.SIZE') parts.push(`RFC822.SIZE ${Buffer.byteLength(m.raw)}`)
            else if (item === 'BODY.PEEK[]') {
              parts.push('BODY[] ')
              literals.push(Buffer.from(m.raw, 'utf8'))
            } else if (item.startsWith('BODY.PEEK[HEADER.FIELDS')) {
              const fields = /\(([^)]*)\)/.exec(item)[1].toLowerCase().split(' ')
              const head = readHeaders(m.raw.slice(0, m.raw.indexOf('\r\n\r\n')))
                .filter((h) => fields.includes(h.name.toLowerCase()))
                .map((h) => `${h.name}: ${h.value}\r\n`)
                .join('')
              parts.push(`${item.replace('BODY.PEEK', 'BODY')} `)
              literals.push(Buffer.from(`${head}\r\n`, 'utf8'))
            }
          }
          // Write literals in place: "KEY {n}\r\n<bytes>" for each body item.
          let out = Buffer.from(`* ${index + 1} FETCH (`)
          let literal = 0
          parts.forEach((part, k) => {
            const sep = k ? ' ' : ''
            if (part.endsWith('] ')) {
              const bytes = literals[literal++]
              out = Buffer.concat([out, Buffer.from(`${sep}${part}{${bytes.length}}\r\n`), bytes])
            } else out = Buffer.concat([out, Buffer.from(`${sep}${part}`)])
          })
          send(Buffer.concat([out, Buffer.from(')\r\n')]))
        })
        return ok()
      }
      if (command === 'STORE') {
        const op = String(args[1]).toUpperCase()
        const values = (Array.isArray(args[2]) ? args[2] : [args[2]]).map((v) => decodeLabel(String(v)))
        for (const m of pick(args[0])) {
          const target = op.includes('X-GM-LABELS') ? m.labels : m.flags
          for (const v of values) {
            if (op.startsWith('+')) target.add(v)
            else target.delete(v)
          }
        }
        return ok()
      }
      if (command === 'MOVE') {
        const to = String(args[1])
        for (const m of pick(args[0])) {
          if (to === '[Gmail]/Trash') m.location = 'trash'
          else if (to === '[Gmail]/Spam') m.location = 'spam'
          else {
            m.location = 'all'
            if (to === 'INBOX') m.labels.add('\\Inbox')
            else m.labels.add(decodeLabel(to))
          }
          m.uid = store.nextUid++
        }
        return ok()
      }
      if (command === 'EXPUNGE') {
        const doomed = new Set(pick(args[0]).filter((m) => m.flags.has('\\Deleted')))
        store.messages = store.messages.filter((m) => !doomed.has(m))
        return ok()
      }
      send(`${tag} BAD unknown command ${command}`)
    }
  }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { host: '127.0.0.1', port: server.address().port, secure: false, close: () => closeServer(server) }
}

export async function startFakeSmtp(stores, { refuse = false, fileAfterMs = 0, bareReplies = false } = {}) {
  const all = Array.isArray(stores) ? stores : [stores]
  const server = track(net.createServer((socket) => {
    let store = all[0]
    let buffer = ''
    let inData = false
    let envelope = { from: undefined, recipients: [] }
    const send = (line) => socket.write(`${line}\r\n`)
    send('220 smtp.fake ESMTP ready')
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end < 0) return
          const data = buffer
            .slice(0, end)
            .split('\r\n')
            .map((l) => (l.startsWith('..') ? l.slice(1) : l))
            .join('\r\n')
          buffer = buffer.slice(end + 5)
          inData = false
          store.sent.push({ ...envelope, data })
          // Real Gmail files the sent copy a moment after accepting the message.
          const file = () => store.add({ raw: `${data}\r\n`, labels: ['\\Sent'], flags: ['\\Seen'] })
          if (fileAfterMs) setTimeout(file, fileAfterMs)
          else file()
          envelope = { from: undefined, recipients: [] }
          send(bareReplies ? '250' : '250 2.0.0 OK queued')
          continue
        }
        const crlf = buffer.indexOf('\r\n')
        if (crlf < 0) return
        const line = buffer.slice(0, crlf)
        buffer = buffer.slice(crlf + 2)
        const verb = line.split(' ')[0].toUpperCase()
        if (verb === 'EHLO') {
          send('250-smtp.fake at your service')
          send('250 AUTH LOGIN PLAIN')
        } else if (verb === 'AUTH') {
          const [, user, password] = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString('utf8').split('\0')
          store = all.find((s) => s.user === user) ?? all[0]
          if (refuse || user !== store.user || password !== store.password) {
            send('535-5.7.8 Username and Password not accepted. For more information, go to')
            send('535 5.7.8  https://support.google.com/mail/?p=BadCredentials')
          } else send('235 2.7.0 Accepted')
        } else if (verb === 'MAIL') {
          envelope.from = /<([^>]*)>/.exec(line)?.[1]
          send('250 2.1.0 OK')
        } else if (verb === 'RCPT') {
          envelope.recipients.push(/<([^>]*)>/.exec(line)?.[1])
          send('250 2.1.5 OK')
        } else if (verb === 'DATA') {
          inData = true
          send('354 Go ahead')
        } else if (verb === 'QUIT') {
          send('221 2.0.0 closing connection')
          socket.end()
        } else send('502 5.5.1 Unrecognized command')
      }
    })
  }))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { host: '127.0.0.1', port: server.address().port, secure: false, close: () => closeServer(server) }
}

function closeServer(server) {
  return new Promise((resolve) => {
    for (const socket of server.sockets ?? []) socket.destroy()
    server.close(resolve)
  })
}

function track(server) {
  server.sockets = new Set()
  server.on('connection', (socket) => {
    server.sockets.add(socket)
    socket.on('close', () => server.sockets.delete(socket))
  })
  return server
}

export const parsed = (raw) => parseMessage(Buffer.from(raw, 'utf8'))
