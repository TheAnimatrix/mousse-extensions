// Local stand-ins for imap.mail.yahoo.com and smtp.mail.yahoo.com over plain TCP. They copy what is documented or was
// observed of Yahoo's server, oddities included: EMAILID and THREADID, a folder per message, a search cap without a
// word, a lone EMAILID search that ignores the open folder, silent success on a missing UID, \Deleted that removes at
// once, an unindexed Spam folder, and a Sent copy that comes later. Nothing here talks to Yahoo.
import net from 'node:net'
import { parseTokens, responseEnd } from '../lib/imap.mjs'
import { bodiesOf, parseMessage, readHeaders } from '../lib/mime-parse.mjs'

const SPECIAL = { Archive: '\\Archive', Draft: '\\Drafts', Bulk: '\\Junk', Sent: '\\Sent', Trash: '\\Trash' }

export function message({ from = 'Asha Rao <asha@example.com>', to = 'me@yahoo.com', subject = 'Hello', body = 'Hi', messageId = `<${Math.random()}@example.com>`, inReplyTo, type = 'text/plain; charset="UTF-8"', extraHeaders = [] } = {}) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    'Date: Tue, 08 Dec 2026 10:00:00 +0000',
    `Message-ID: ${messageId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
    ...extraHeaders,
    'MIME-Version: 1.0',
    `Content-Type: ${type}`,
    '',
    body,
    ''
  ].join('\r\n')
}

export const withFile = (options = {}) =>
  message({
    ...options,
    type: 'multipart/mixed; boundary="MIX"',
    body: ['--MIX', 'Content-Type: text/plain; charset="UTF-8"', '', options.text ?? 'See the file.', '--MIX', `Content-Type: application/pdf; name="${options.filename ?? 'invoice.pdf'}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${options.filename ?? 'invoice.pdf'}"`, '', Buffer.from(options.file ?? 'PDF BYTES').toString('base64'), '--MIX--'].join('\r\n')
  })

export class MailStore {
  constructor({ user = 'me@yahoo.com', password = 'abcdabcdabcdabcd', cap = 1000 } = {}) {
    Object.assign(this, { user, password, cap, folders: ['Archive', 'Bulk', 'Draft', 'Inbox', 'Sent', 'Trash', 'Work', 'Café'], messages: [], sent: [], commands: [], logins: 0, nextUid: 100, nextThread: 500 })
  }

  add(raw, { folder = 'Inbox', flags = [], date = '2026-12-08T10:00:00Z', thread } = {}) {
    const headers = readHeaders(raw.slice(0, raw.indexOf('\r\n\r\n')))
    const get = (n) => headers.find((h) => h.name.toLowerCase() === n)?.value
    const parent = this.messages.find((m) => m.messageId === get('in-reply-to'))
    const uid = this.nextUid++
    const m = { uid, id: `AHv3_oRr-${uid}xYz`, thread: thread === undefined ? (parent?.thread ?? this.nextThread++) : thread, folder, flags: new Set(flags), raw, date: new Date(date), messageId: get('message-id') }
    this.messages.push(m)
    return m
  }

  in(folder) {
    return this.messages.filter((m) => m.folder === folder).sort((a, b) => a.uid - b.uid)
  }
}

const q = (s) => `"${String(s).replace(/["\\]/g, '\\$&')}"`
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')
const pad = (n) => String(n).padStart(2, '0')
const imapDate = (d) => `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`
const dayOf = (text) => {
  const [d, m, y] = String(text).split('-')
  if (!MONTHS.includes(m) || !(Number(y) > 1970)) throw new Error('bad date')
  return Date.UTC(Number(y), MONTHS.indexOf(m), Number(d))
}
const decodeName = (name) => (/^inbox$/i.test(name) ? 'Inbox' : name.replace('Caf&AOk-', 'Café'))
const encodeName = (name) => name.replace('Café', 'Caf&AOk-')

function structure(part) {
  const params = (type) => {
    const found = [...type.matchAll(/;\s*([\w*-]+)="?([^";]+)"?/g)].map((m) => `${q(m[1])} ${q(m[2])}`)
    return found.length ? `(${found.join(' ')})` : 'NIL'
  }
  const get = (n) => part.headers.find((h) => h.name.toLowerCase() === n)?.value ?? ''
  if (part.parts) return `(${part.parts.map(structure).join('')} ${q(part.mimeType.split('/')[1])} ${params(get('content-type'))} NIL NIL)`
  const [type, sub] = part.mimeType.split('/')
  const encoding = get('content-transfer-encoding') || '7bit'
  const size = encoding === 'base64' ? Math.ceil((part.body.size * 78) / 57) : part.body.size
  const disposition = get('content-disposition')
  return `(${q(type)} ${q(sub)} ${params(get('content-type'))} NIL NIL ${q(encoding)} ${size}${type === 'text' ? ' 1' : ''} NIL ${disposition ? `(${q(disposition.split(';')[0])} ${params(disposition)})` : 'NIL'} NIL NIL)`
}

/** `stores`: one MailStore or several, one per login. */
export async function startFakeImap(stores, { login, plainList = false, failFolder, failFetch, noThreads = false } = {}) {
  const all = Array.isArray(stores) ? stores : [stores]
  const capability = `CAPABILITY IMAP4rev1 SASL-IR ID MOVE NAMESPACE UIDPLUS LITERAL+ OBJECTID PARTIAL${plainList ? '' : ' LIST-EXTENDED LIST-STATUS SPECIAL-USE'}`
  const fake = { host: '127.0.0.1', secure: false, connections: 0, open: 0, mostOpen: 0 }
  const server = track(
    net.createServer((socket) => {
      let store = all[0]
      let buffer = Buffer.alloc(0)
      let acked = 0
      let selected
      let loggedIn = false
      fake.connections++
      fake.mostOpen = Math.max(fake.mostOpen, ++fake.open)
      socket.on('close', () => fake.open--)
      const send = (line) => socket.write(typeof line === 'string' ? `${line}\r\n` : line)
      send('* OK Welcome! IMAP Server up and ready to accept your request')
      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        for (;;) {
          const crlf = buffer.indexOf('\r\n', acked)
          if (crlf >= 0 && /\{(\d+)\}$/.test(buffer.toString('latin1', Math.max(0, crlf - 20), crlf)) && buffer.length === crlf + 2) {
            acked = crlf + 2
            send('+ OK')
            return
          }
          const end = responseEnd(buffer)
          if (end < 0) return
          const unit = buffer.subarray(0, end - 2)
          buffer = buffer.subarray(end)
          acked = 0
          handle(parseTokens(unit))
        }
      })

      const handle = ([tag, first, ...rest]) => {
        let command = String(first).toUpperCase()
        let args = rest
        const uidMode = command === 'UID'
        if (uidMode) {
          command = String(args[0]).toUpperCase()
          args = args.slice(1)
        }
        const text = (a) => (Buffer.isBuffer(a) ? a.toString('utf8') : a)
        store.commands.push([command, ...args.map(text)])
        const ok = (said = `${command} completed`) => send(`${tag} OK ${said}`)
        const no = (said) => send(`${tag} NO ${said}`)
        const bad = (said) => send(`${tag} BAD [CLIENTBUG] ${said}`)
        if (command === 'LOGOUT') {
          send('* BYE IMAP4rev1 Server logging out')
          ok()
          return socket.end()
        }
        if (command === 'CAPABILITY') {
          send(`* ${capability}`)
          return ok()
        }
        if (command === 'LOGIN') {
          store = all.find((s) => s.user === args[0]) ?? all[0]
          store.logins++
          const answer = login?.(store.logins)
          if (answer) return no(answer)
          if (args[0] !== store.user || args[1] !== store.password) return no('[AUTHENTICATIONFAILED] LOGIN Invalid credentials')
          loggedIn = true
          return ok()
        }
        if (!loggedIn) return bad('not logged in')
        if (command === 'ID' || command === 'NOOP') return ok()
        if (command === 'LIST') {
          for (const name of store.folders) {
            const special = plainList ? '' : (SPECIAL[name] ?? '')
            send(`* LIST (${special ? `${special} ` : ''}\\HasNoChildren) "/" ${q(encodeName(name))}`)
            if (args.length > 2) send(`* STATUS ${q(encodeName(name))} (MESSAGES ${store.in(name).length} UNSEEN ${store.in(name).filter((m) => !m.flags.has('\\Seen')).length} MAILBOXID (${store.folders.indexOf(name) + 1}))`)
          }
          return ok()
        }
        if (command === 'SELECT') {
          const name = decodeName(String(args[0]))
          selected = undefined
          if (!store.folders.includes(name)) return no('[NONEXISTENT] Unknown Mailbox')
          if (failFolder === name) return no('[CANNOT] SELECT failed')
          selected = name
          send(`* ${store.in(name).length} EXISTS`)
          return ok('[READ-WRITE] SELECT completed; now in selected state')
        }
        if (command === 'CREATE') {
          store.folders.push(decodeName(String(args[0])))
          return ok()
        }
        if (command === 'RENAME') {
          const [from, to] = args.map((a) => decodeName(String(a)))
          store.folders = store.folders.map((f) => (f === from ? to : f))
          for (const m of store.messages) if (m.folder === from) m.folder = to
          return ok()
        }
        if (command === 'APPEND') {
          const m = store.add(args.find((a) => Buffer.isBuffer(a)).toString('utf8'), { folder: decodeName(String(args[0])), flags: Array.isArray(args[1]) ? args[1] : [] })
          return ok(`[APPENDUID 1 ${m.uid}] APPEND completed`)
        }
        if (!selected || !uidMode) return bad('no mailbox selected, or not a UID command')
        const pick = (set) => store.in(selected).filter((m) => String(set).split(',').map(Number).includes(m.uid))

        if (command === 'SEARCH') {
          let i = 0
          let emailIdOnly = false
          const next = () => {
            const key = String(args[i++]).toUpperCase()
            const value = () => String(text(args[i++])).toLowerCase()
            const words = (get) => {
              const wanted = value()
              return (m) => m.folder !== 'Bulk' && get(m).toLowerCase().includes(wanted)
            }
            const head = (m, name) => parseMessage(Buffer.from(m.raw)).headers.find((h) => h.name.toLowerCase() === name)?.value ?? ''
            const flag = (name, on) => (m) => m.flags.has(name) === on
            const received = (test) => {
              const d = dayOf(args[i++])
              return (m) => test(Math.floor(m.date.getTime() / 86_400_000) * 86_400_000, d)
            }
            switch (key) {
              case 'ALL': return () => true
              case 'NOT': { const a = next(); return (m) => !a(m) }
              case 'OR': { const a = next(); const b = next(); return (m) => a(m) || b(m) }
              case 'SEEN': return flag('\\Seen', true)
              case 'UNSEEN': return flag('\\Seen', false)
              case 'FLAGGED': return flag('\\Flagged', true)
              case 'UNFLAGGED': return flag('\\Flagged', false)
              case 'ANSWERED': return flag('\\Answered', true)
              case 'UNANSWERED': return flag('\\Answered', false)
              case 'SINCE': return received((a, b) => a >= b)
              case 'BEFORE': return received((a, b) => a < b)
              case 'ON': return received((a, b) => a === b)
              case 'LARGER': { const n = Number(value()); return (m) => m.raw.length > n }
              case 'SMALLER': { const n = Number(value()); return (m) => m.raw.length < n }
              case 'FROM': { const wanted = value(); return (m) => head(m, 'from').toLowerCase().includes(wanted) }
              case 'TO': case 'CC': case 'BCC': { const wanted = value(); return (m) => head(m, key.toLowerCase()).toLowerCase().includes(wanted) }
              case 'SUBJECT': return words((m) => head(m, 'subject'))
              case 'TEXT': return words((m) => { const p = parseMessage(Buffer.from(m.raw)); return `${p.headers.map((h) => h.value).join('\n')}\n${bodiesOf(p).text ?? ''}` })
              case 'HEADER': {
                if (String(args[i++]).toLowerCase() !== 'message-id') throw new Error('[CANNOT] header')
                const wanted = value()
                return (m) => (m.messageId ?? '').toLowerCase() === wanted
              }
              case 'EMAILID': { const wanted = String(args[i++]); emailIdOnly = args.length === 2; return (m) => m.id === wanted }
              case 'THREADID': { const wanted = Number(args[i++]); return (m) => m.thread === wanted }
              default: throw new Error(`unsupported search ${key}`)
            }
          }
          const tests = []
          try {
            if (String(args[0]).toUpperCase() === 'CHARSET') i = 2
            while (i < args.length) tests.push(next())
          } catch (err) {
            return bad(err.message)
          }
          let found = (emailIdOnly ? store.messages : store.in(selected)).filter((m) => tests.every((t) => t(m)))
          if (String(args[0]).toUpperCase() !== 'ALL') found = found.sort((a, b) => b.date - a.date).slice(0, store.cap)
          send(`* SEARCH${found.map((m) => ` ${m.uid}`).join('')}`)
          return ok('UID SEARCH completed')
        }
        if (command === 'FETCH') {
          if (failFetch?.(selected)) return socket.destroy()
          store.in(selected).forEach((m, index) => {
            if (!pick(args[0]).includes(m)) return
            const pieces = [Buffer.from(`* ${index + 1} FETCH (MODSEQ (1638340694104)`)]
            const raw = Buffer.from(m.raw, 'utf8')
            const split = raw.indexOf('\r\n\r\n')
            const literal = (key, bytes) => pieces.push(Buffer.from(` ${key} {${bytes.length}}\r\n`), bytes)
            for (const item of args[1].map(String)) {
              const partial = /<0\.(\d+)>$/.exec(item)
              const cut = (bytes) => (partial ? bytes.subarray(0, Number(partial[1])) : bytes)
              const suffix = partial ? '<0>' : ''
              if (item === 'UID') pieces.push(Buffer.from(` UID ${m.uid}`))
              else if (item === 'EMAILID') pieces.push(Buffer.from(` EMAILID (${m.id})`))
              else if (item === 'THREADID') pieces.push(Buffer.from(noThreads || m.thread === null ? ' THREADID NIL' : ` THREADID (${m.thread})`))
              else if (item === 'FLAGS') pieces.push(Buffer.from(` FLAGS (${[...m.flags].join(' ')})`))
              else if (item === 'INTERNALDATE') pieces.push(Buffer.from(` INTERNALDATE "${imapDate(m.date)}"`))
              else if (item === 'RFC822.SIZE') pieces.push(Buffer.from(` RFC822.SIZE ${raw.length}`))
              else if (item === 'BODYSTRUCTURE') pieces.push(Buffer.from(` BODYSTRUCTURE ${structure(parseMessage(raw))}`))
              else if (item.startsWith('BODY.PEEK[]')) literal(`BODY[]${suffix}`, cut(raw))
              else if (item.startsWith('BODY.PEEK[TEXT]')) literal(`BODY[TEXT]${suffix}`, cut(raw.subarray(split + 4)))
              else if (item.startsWith('BODY.PEEK[HEADER.FIELDS')) {
                const fields = /\(([^)]*)\)/.exec(item)[1].toLowerCase().split(' ')
                const kept = readHeaders(m.raw.slice(0, m.raw.indexOf('\r\n\r\n'))).filter((h) => fields.includes(h.name.toLowerCase()))
                literal(item.replace('BODY.PEEK', 'BODY'), Buffer.from(`${kept.map((h) => `${h.name}: ${h.value}\r\n`).join('')}\r\n`))
              } else throw new Error(`fake: ${item}`)
            }
            send(Buffer.concat([...pieces, Buffer.from(')\r\n')]))
          })
          return ok('UID FETCH completed')
        }
        if (command === 'STORE') {
          for (const m of pick(args[0])) for (const f of args[2]) String(args[1]).startsWith('+') ? m.flags.add(f) : m.flags.delete(f)
          store.messages = store.messages.filter((m) => !m.flags.has('\\Deleted'))
          return ok('UID STORE completed')
        }
        if (command === 'MOVE') {
          const to = decodeName(String(args[1]))
          if (!store.folders.includes(to)) return no('[TRYCREATE] no such mailbox')
          const moved = pick(args[0]).map((m) => {
            const from = m.uid
            Object.assign(m, { uid: store.nextUid++, folder: to })
            return [from, m.uid]
          })
          if (moved.length) send(`* OK [COPYUID 1 ${moved.map((x) => x[0]).join(',')} ${moved.map((x) => x[1]).join(',')}]`)
          return ok('UID MOVE completed')
        }
        if (command === 'EXPUNGE') return ok()
        bad(`unknown command ${command}`)
      }
    })
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return Object.assign(fake, { port: server.address().port, close: () => closeServer(server) })
}

/** `answer(verb, line)` may replace a reply; returning null drops the connection. */
export async function startFakeSmtp(stores, { fileAfterMs = 0, answer = () => undefined } = {}) {
  const all = Array.isArray(stores) ? stores : [stores]
  const server = track(
    net.createServer((socket) => {
      let store = all[0]
      let buffer = ''
      let inData = false
      let envelope = { recipients: [] }
      const reply = (verb, line, usual) => {
        const other = answer(verb, line)
        if (other === null) return socket.destroy()
        socket.write(`${other ?? usual}\r\n`)
        return other === undefined
      }
      socket.write('220 smtp.mail.yahoo.com ESMTP ready\r\n')
      socket.setEncoding('utf8')
      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        buffer += chunk
        for (;;) {
          if (inData) {
            const end = buffer.indexOf('\r\n.\r\n')
            if (end < 0) return
            const data = buffer.slice(0, end).split('\r\n').map((l) => (l.startsWith('..') ? l.slice(1) : l)).join('\r\n')
            buffer = buffer.slice(end + 5)
            inData = false
            if (reply('MESSAGE', '', '250 OK , completed')) {
              store.sent.push({ ...envelope, data })
              const target = store
              const file = () => target.add(`${data}\r\n`, { folder: 'Sent', flags: ['\\Seen'], date: '2026-12-09T10:00:00Z' })
              if (fileAfterMs === 0) file()
              else if (Number.isFinite(fileAfterMs)) setTimeout(file, fileAfterMs).unref()
            }
            continue
          }
          const crlf = buffer.indexOf('\r\n')
          if (crlf < 0) return
          const line = buffer.slice(0, crlf)
          buffer = buffer.slice(crlf + 2)
          const verb = line.split(' ')[0].toUpperCase()
          if (verb === 'EHLO') reply(verb, line, '250-hermes Hello\r\n250-PIPELINING\r\n250 AUTH PLAIN LOGIN')
          else if (verb === 'AUTH') {
            const [, user, password] = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString('utf8').split('\0')
            store = all.find((s) => s.user === user) ?? all[0]
            reply(verb, line, user === store.user && password === store.password ? '235 2.0.0 OK' : '535 5.7.0 (#AUTH005) Too many bad auth attempts.'.replace('Too many bad auth attempts.', 'Authentication failed.'))
          } else if (verb === 'MAIL') {
            envelope = { from: /<([^>]*)>/.exec(line)?.[1], recipients: [] }
            reply(verb, line, '250 OK , completed')
          } else if (verb === 'RCPT') {
            envelope.recipients.push(/<([^>]*)>/.exec(line)?.[1])
            reply(verb, line, '250 OK , completed')
          } else if (verb === 'DATA') inData = reply(verb, line, '354 Start Mail. End with CRLF.CRLF')
          else if (verb === 'QUIT') socket.end('221 Service Closing transmission\r\n')
        }
      })
    })
  )
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { host: '127.0.0.1', port: server.address().port, secure: false, close: () => closeServer(server) }
}

function closeServer(server) {
  return new Promise((resolve) => {
    for (const socket of server.sockets) socket.destroy()
    server.close(resolve)
  })
}

function track(server) {
  server.sockets = new Set()
  server.on('connection', (socket) => {
    socket.setNoDelay(true)
    server.sockets.add(socket)
    socket.on('close', () => server.sockets.delete(socket))
  })
  return server
}
