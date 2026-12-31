// A small SMTP client over implicit TLS (node:tls, port 465): EHLO, AUTH PLAIN, MAIL, RCPT, DATA. No dependencies.
import net from 'node:net'
import tls from 'node:tls'

export const SMTP_TIMEOUT_MS = 120_000

export class SmtpError extends Error {
  constructor(message, { code, network = false, stage } = {}) {
    super(message)
    this.name = 'SmtpError'
    this.code = code // the three-digit reply code
    this.network = network
    this.stage = stage
  }
}

/** Dot-stuffs a message and makes every line end in CRLF. */
export function dotStuff(data) {
  return String(data)
    .replace(/\r?\n/g, '\r\n')
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n')
}

/**
 * Sends one message.
 * @param {{ host: string, port: number, secure?: boolean, user: string, password: string, from: string,
 *   recipients: string[], data: string, timeoutMs?: number, clientName?: string }} options
 * `secure: false` (plain TCP) exists for tests only.
 */
export async function sendMail({ host, port, secure = true, user, password, from, recipients, data, timeoutMs = SMTP_TIMEOUT_MS, clientName = 'mousse.local' }) {
  const socket = await new Promise((resolve, reject) => {
    const onError = (err) => reject(new SmtpError(err.message, { network: true, stage: 'connect' }))
    const s = secure ? tls.connect({ host, port, servername: host }, () => resolve(s)) : net.connect({ host, port }, () => resolve(s))
    s.once('error', onError)
    s.setTimeout(timeoutMs, () => s.destroy(new Error(`no answer from ${host} in ${Math.round(timeoutMs / 1000)} seconds`)))
  })
  let buffer = ''
  const waiters = []
  const replies = []
  let failure
  const settle = () => {
    for (;;) {
      // A reply is complete at a line "NNN text" (a space after the code, not a dash).
      const match = /(^|\r\n)(\d{3})(?: [^\r\n]*)?\r\n/.exec(buffer)
      if (!match) return
      const end = match.index + match[0].length
      const text = buffer.slice(0, end).trim()
      buffer = buffer.slice(end)
      const reply = { code: Number(match[2]), text: text.split('\r\n').map((l) => l.slice(4)).join(' ').trim() }
      const waiter = waiters.shift()
      if (waiter) waiter.resolve(reply)
      else replies.push(reply)
    }
  }
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buffer += chunk
    settle()
  })
  const onFail = (err) => {
    failure ??= new SmtpError(err?.message ?? 'the connection closed', { network: true })
    for (const waiter of waiters.splice(0)) waiter.reject(failure)
  }
  socket.on('error', onFail)
  socket.on('close', () => onFail(new Error('the connection closed')))
  const reply = () => {
    if (replies.length) return Promise.resolve(replies.shift())
    if (failure) return Promise.reject(failure)
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
  }
  const expect = async (stage, ok, line) => {
    if (line !== undefined) socket.write(`${line}\r\n`)
    let answer
    try {
      answer = await reply()
    } catch (err) {
      // After the message's last byte, a lost connection doesn't say whether it was sent: the caller needs the stage.
      throw new SmtpError(err.message, { network: true, stage })
    }
    if (!ok.includes(answer.code)) throw new SmtpError(answer.text, { code: answer.code, stage })
    return answer
  }
  try {
    await expect('greeting', [220])
    await expect('hello', [250], `EHLO ${clientName}`)
    await expect('auth', [235], `AUTH PLAIN ${Buffer.from(`\0${user}\0${password}`, 'utf8').toString('base64')}`)
    await expect('from', [250], `MAIL FROM:<${from}>`)
    for (const recipient of recipients) await expect('to', [250, 251], `RCPT TO:<${recipient}>`)
    await expect('data', [354], 'DATA')
    socket.write(`${dotStuff(data)}\r\n.\r\n`)
    const done = await expect('message', [250])
    socket.write('QUIT\r\n')
    return { response: done.text }
  } finally {
    socket.end()
    setTimeout(() => socket.destroy(), 1000).unref?.()
  }
}
