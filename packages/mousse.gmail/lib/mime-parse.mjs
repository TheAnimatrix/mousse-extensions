// Parses raw RFC 5322 / MIME messages (from IMAP) into the Gmail API's message shape:
// { mimeType, filename, headers: [{ name, value }], body: { data (base64url), size }, parts: [...], partId }.
// Header values come back decoded, as the Gmail API returns them.

/** Decodes RFC 2047 encoded-words ("=?UTF-8?B?...?=", "=?ISO-8859-1?Q?...?="). */
export function decodeWords(value) {
  return String(value ?? '')
    .replace(/\?=\s+=\?/g, '?==?') // whitespace between encoded words is not shown
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset, encoding, text) => {
      try {
        const bytes =
          encoding.toUpperCase() === 'B'
            ? Buffer.from(text, 'base64')
            : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')
        return decodeBytes(bytes, charset.replace(/\*.*$/, ''))
      } catch {
        return whole
      }
    })
}

export function decodeBytes(bytes, charset) {
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes)
    } catch {
      // unknown label
    }
  }
  return bytes.toString('utf8')
}

function decodeQuotedPrintable(text) {
  const bytes = []
  const src = text.replace(/=\r?\n/g, '')
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(src.slice(i + 1, i + 3))) {
      bytes.push(parseInt(src.slice(i + 1, i + 3), 16))
      i += 2
    } else bytes.push(src.charCodeAt(i) & 0xff)
  }
  return Buffer.from(bytes)
}

/** Splits a header block into [{ name, value }] with folded lines joined; values stay encoded. */
export function readHeaders(block) {
  const out = []
  for (const line of block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    out.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() })
  }
  return out
}

/** Parses "type/subtype; a=b; c="d"" and RFC 2231 "name*=UTF-8''..." parameters. */
export function parseParams(value) {
  const [first, ...rest] = splitParams(String(value ?? ''))
  const params = {}
  const continued = {}
  for (const piece of rest) {
    const eq = piece.indexOf('=')
    if (eq < 0) continue
    let key = piece.slice(0, eq).trim().toLowerCase()
    let val = piece.slice(eq + 1).trim()
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/\\(.)/g, '$1')
    const section = /^(.+)\*(\d+)(\*?)$/.exec(key)
    if (section) {
      ;(continued[section[1]] ??= []).push({ n: Number(section[2]), val, encoded: Boolean(section[3]) })
      continue
    }
    if (key.endsWith('*')) {
      key = key.slice(0, -1)
      val = decode2231(val)
    }
    params[key] = val
  }
  for (const [key, pieces] of Object.entries(continued)) {
    pieces.sort((a, b) => a.n - b.n)
    const joined = pieces.map((p) => p.val).join('')
    params[key] = pieces[0].encoded ? decode2231(joined) : joined
  }
  return { value: first.trim().toLowerCase(), params }
}

function splitParams(value) {
  const out = []
  let current = ''
  let quoted = false
  for (const ch of value) {
    if (ch === '"') quoted = !quoted
    if (ch === ';' && !quoted) {
      out.push(current)
      current = ''
    } else current += ch
  }
  out.push(current)
  return out
}

function decode2231(value) {
  const match = /^([^']*)'[^']*'(.*)$/.exec(value)
  if (!match) return value
  try {
    const bytes = Buffer.from(match[2].replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1')
    return decodeBytes(bytes, match[1] || 'utf-8')
  } catch {
    return match[2]
  }
}

const headerOf = (headers, name) => headers.find((h) => h.name.toLowerCase() === name)?.value

/** Parses a raw message (Buffer) into the Gmail API payload shape. */
export function parseMessage(raw, partId = '') {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
  let split = buf.indexOf('\r\n\r\n')
  let gap = 4
  const lf = buf.indexOf('\n\n')
  if (split < 0 || (lf >= 0 && lf < split)) {
    split = lf
    gap = 2
  }
  // A part may have no headers at all and start with the blank line.
  if (buf[0] === 0x0d && buf[1] === 0x0a) [split, gap] = [0, 2]
  else if (buf[0] === 0x0a) [split, gap] = [0, 1]
  const headerBlock = split < 0 ? buf.toString('latin1') : buf.toString('latin1', 0, split)
  const body = split < 0 ? Buffer.alloc(0) : buf.subarray(split + gap)
  // Headers are 7-bit by the rules; raw 8-bit ones are almost always UTF-8.
  const rawHeaders = readHeaders(Buffer.from(headerBlock, 'latin1').toString('utf8'))
  const headers = rawHeaders.map((h) => ({ name: h.name, value: decodeWords(h.value) }))
  const type = parseParams(headerOf(rawHeaders, 'content-type') ?? 'text/plain; charset=us-ascii')
  const disposition = parseParams(headerOf(rawHeaders, 'content-disposition') ?? '')
  const filename = decodeWords(disposition.params.filename ?? type.params.name ?? '')
  const part = { partId, mimeType: type.value || 'text/plain', filename, headers, body: { size: 0 } }

  if (part.mimeType.startsWith('multipart/') && type.params.boundary) {
    part.parts = splitMultipart(body, type.params.boundary).map((child, i) => parseMessage(child, partId === '' ? String(i) : `${partId}.${i}`))
    return part
  }
  const encoding = (headerOf(rawHeaders, 'content-transfer-encoding') ?? '').trim().toLowerCase()
  let bytes = body
  if (encoding === 'base64') bytes = Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
  else if (encoding === 'quoted-printable') bytes = decodeQuotedPrintable(body.toString('latin1'))
  part.body = { size: bytes.length, data: bytes.toString('base64url') }
  if (!filename && part.mimeType === 'message/rfc822') part.filename = 'message.eml'
  return part
}

function splitMultipart(body, boundary) {
  const text = body.toString('latin1')
  const marker = `--${boundary}`
  const parts = []
  let pos = text.indexOf(marker)
  while (pos >= 0) {
    const after = pos + marker.length
    if (text.startsWith('--', after)) break
    const start = text.indexOf('\n', after)
    if (start < 0) break
    const next = text.indexOf(`\n${marker}`, start)
    const end = next < 0 ? text.length : next
    let chunk = text.slice(start + 1, end)
    if (chunk.endsWith('\r')) chunk = chunk.slice(0, -1)
    parts.push(Buffer.from(chunk, 'latin1'))
    pos = next < 0 ? -1 : next + 1
  }
  return parts
}

/** The text and HTML bodies and attachment list of a parsed message. */
export function bodiesOf(payload) {
  let text
  let html
  const attachments = []
  const walk = (part) => {
    if (!part) return
    if (part.parts) return part.parts.forEach(walk)
    const disposition = (headerOf(part.headers, 'content-disposition') ?? '').toLowerCase()
    if (part.filename || disposition.startsWith('attachment')) {
      attachments.push({ id: part.partId, partId: part.partId, filename: part.filename, mimeType: part.mimeType, size: part.body.size })
      return
    }
    const bytes = Buffer.from(part.body.data ?? '', 'base64url')
    const charset = parseParams(headerOf(part.headers, 'content-type') ?? '').params.charset
    if (part.mimeType === 'text/plain' && text === undefined) text = decodeBytes(bytes, charset)
    else if (part.mimeType === 'text/html' && html === undefined) html = decodeBytes(bytes, charset)
  }
  walk(payload)
  return { text, html, attachments }
}

/** Finds a part by partId. */
export function findPart(payload, partId) {
  if (!payload) return undefined
  if (payload.partId === partId) return payload
  for (const child of payload.parts ?? []) {
    const found = findPart(child, partId)
    if (found) return found
  }
  return undefined
}
