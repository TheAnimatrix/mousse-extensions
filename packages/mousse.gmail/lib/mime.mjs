// Builds RFC 5322 / MIME messages for the Gmail REST API (`raw`, base64url).
import { randomBytes } from 'node:crypto'

const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
const isAscii = (value) => /^[\x20-\x7e]*$/.test(value)

/** RFC 2047 encoded-word for headers that aren't plain ASCII. */
export const encodeHeader = (value) => {
  const clean = oneLine(value)
  return isAscii(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`
}

const wrap76 = (base64) => base64.replace(/.{76}(?=.)/g, '$&\r\n')
const base64Body = (buffer) => wrap76(buffer.toString('base64'))
const list = (value) => (Array.isArray(value) ? value : value ? [value] : []).map(oneLine).filter(Boolean)
const quoteParam = (value) => `"${oneLine(value).replace(/["\\]/g, '\\$&')}"`

function filenameParam(name) {
  const clean = oneLine(name)
  return isAscii(clean) ? `filename=${quoteParam(clean)}` : `filename*=UTF-8''${encodeURIComponent(clean)}`
}

function textPart(type, content) {
  return { header: `Content-Type: text/${type}; charset="UTF-8"\r\nContent-Transfer-Encoding: base64`, body: base64Body(Buffer.from(content, 'utf8')) }
}

const partText = (part) => `${part.header}\r\n\r\n${part.body}`

function attachmentPart(attachment, index) {
  const type = oneLine(attachment.mimeType) || 'application/octet-stream'
  const name = attachment.filename ? `; ${filenameParam(attachment.filename).replace('filename', 'name')}` : ''
  const disposition = attachment.inline ? 'inline' : 'attachment'
  const lines = [`Content-Type: ${type}${name}`, 'Content-Transfer-Encoding: base64']
  lines.push(`Content-Disposition: ${disposition}${attachment.filename ? `; ${filenameParam(attachment.filename)}` : ''}`)
  if (attachment.inline) lines.push(`Content-ID: <att${index}>`)
  const bytes = Buffer.isBuffer(attachment.content) ? attachment.content : Buffer.from(String(attachment.content ?? ''), 'base64')
  return [...lines, '', base64Body(bytes)].join('\r\n')
}

function multipart(subtype, parts, boundary) {
  return {
    header: `Content-Type: multipart/${subtype}; boundary="${boundary}"`,
    body: [...parts.map((part) => `--${boundary}\r\n${part}`), `--${boundary}--`, ''].join('\r\n')
  }
}

/** Sum of attachment bytes, to refuse a message above Gmail's 25 MB limit before sending it. */
export const attachmentBytes = (attachments = []) =>
  attachments.reduce((sum, a) => sum + (Buffer.isBuffer(a.content) ? a.content.length : Buffer.from(String(a.content ?? ''), 'base64').length), 0)

/**
 * @param {{ from?: string, to?: string[]|string, cc?: string[]|string, bcc?: string[]|string, subject?: string,
 *   text?: string, html?: string, attachments?: Array<{ content: string|Buffer, filename?: string, mimeType?: string, inline?: boolean }>,
 *   inReplyTo?: string, references?: string, boundary?: () => string, date?: Date }} message
 * @returns {string} the message as CRLF text
 */
export function buildMime(message) {
  const nextBoundary = message.boundary ?? (() => `mousse-${randomBytes(12).toString('hex')}`)
  const headers = []
  if (message.from) headers.push(`From: ${oneLine(message.from)}`)
  const to = list(message.to)
  const cc = list(message.cc)
  const bcc = list(message.bcc)
  if (to.length) headers.push(`To: ${to.join(', ')}`)
  if (cc.length) headers.push(`Cc: ${cc.join(', ')}`)
  if (bcc.length) headers.push(`Bcc: ${bcc.join(', ')}`)
  headers.push(`Subject: ${encodeHeader(message.subject ?? '')}`)
  if (message.inReplyTo) headers.push(`In-Reply-To: ${oneLine(message.inReplyTo)}`)
  if (message.references) headers.push(`References: ${oneLine(message.references)}`)
  headers.push('MIME-Version: 1.0')

  const text = message.text ?? ''
  const html = message.html
  let content =
    html !== undefined && html !== ''
      ? multipart('alternative', [textPart('plain', text || htmlToText(html)), textPart('html', html)].map(partText), nextBoundary())
      : textPart('plain', text)
  const attachments = message.attachments ?? []
  if (attachments.length) content = multipart('mixed', [partText(content), ...attachments.map(attachmentPart)], nextBoundary())
  return [...headers, content.header, '', content.body].join('\r\n')
}

export const toRaw = (mime) => Buffer.from(mime, 'utf8').toString('base64url')

/** A rough plain-text version of HTML, for the text part and for quoting. */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
