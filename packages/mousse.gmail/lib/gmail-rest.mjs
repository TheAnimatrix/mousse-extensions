// send_message, reply and forward through the Gmail REST API, plus the profile lookup for older single-account
// settings. Google's MCP server only offers sends on /mcp/v1, which needs MCP form elicitation; Mousse guards these
// tools with its own Send card instead.
import { explainGoogleError, GmailError, unreachable } from './errors.mjs'
import { attachmentBytes, buildMime, escapeHtml, htmlToText, toRaw } from './mime.mjs'
import { sameEmail } from './accounts.mjs'

export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me'
const MAX_BYTES = 25 * 1024 * 1024
export const REQUEST_TIMEOUT_MS = 60_000

export class GmailRest {
  constructor({ tokens, fetch = globalThis.fetch, base = GMAIL_API, boundary, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    this.tokens = tokens
    this.timeoutMs = timeoutMs
    this.fetch = fetch
    this.base = base
    this.boundary = boundary
  }

  async request(account, path, { method = 'GET', query, body } = {}) {
    const url = new URL(this.base + path)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null) continue
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item))
    }
    const send = async (force) =>
      this.fetch(url, {
        method,
        headers: { authorization: `Bearer ${await this.tokens.get(account, { force })}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    let res
    try {
      res = await send(false)
      if (res.status === 401) res = await send(true)
    } catch (err) {
      if (err instanceof GmailError) throw err
      throw unreachable(account.email, err)
    }
    let text
    try {
      text = await res.text()
    } catch (err) {
      throw unreachable(account.email, err)
    }
    let data = {}
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = {}
    }
    if (!res.ok) {
      const detail = [data.error?.message, data.error?.status, ...(data.error?.details ?? []).map((d) => d.reason), text].filter(Boolean).join(' ')
      throw (
        explainGoogleError({ status: res.status, text: detail, email: account.email, service: 'gmail.googleapis.com' }) ??
        new GmailError(`Gmail (${account.email ?? 'your account'}) said: ${data.error?.message || text || `HTTP ${res.status}`}`, { account: account.email })
      )
    }
    return data
  }

  async profileEmail(account) {
    const profile = await this.request(account, '/profile')
    return profile.emailAddress
  }

  // The four calls below are all the composing code needs from Gmail. The app-password path (imap-gmail.mjs)
  // overrides them to use IMAP and SMTP instead.

  async metadata(account, messageId, headers) {
    return this.request(account, `/messages/${encodeURIComponent(messageId)}`, { query: { format: 'metadata', metadataHeaders: headers } })
  }

  /** A message in the Gmail API shape ({ id, threadId, payload }), with bodies. */
  async fullMessage(account, messageId) {
    return this.request(account, `/messages/${encodeURIComponent(messageId)}`, { query: { format: 'full' } })
  }

  async attachmentData(account, messageId, attachmentId) {
    return (await this.request(account, `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`)).data
  }

  async sendDraft(account, draftId) {
    const sent = await this.request(account, '/drafts/send', { method: 'POST', body: { id: draftId } })
    return this.describe(account, sent)
  }

  async signature(account) {
    const { sendAs = [] } = await this.request(account, '/settings/sendAs')
    const entry = sendAs.find((s) => sameEmail(s.sendAsEmail, account.email)) ?? sendAs.find((s) => s.isDefault) ?? sendAs.find((s) => s.isPrimary)
    return entry?.signature || ''
  }

  async addSignature(account, args, parts) {
    if (!args.includeSignature) return parts
    const signature = await this.signature(account)
    if (!signature) return parts
    const base = parts.text || (parts.html ? htmlToText(parts.html) : '')
    return {
      text: `${base}\n\n-- \n${htmlToText(signature)}`,
      html: parts.html !== undefined ? `${parts.html}<br><br><div class="gmail_signature">${signature}</div>` : undefined
    }
  }

  async send(account, mime, threadId) {
    const raw = toRaw(mime)
    const sent = await this.request(account, '/messages/send', { method: 'POST', body: { raw, ...(threadId ? { threadId } : {}) } })
    return this.describe(account, sent)
  }

  describe(account, message, extra = {}) {
    const out = { id: message.id, threadId: message.threadId, ...extra }
    if (message.labelIds) out.labelIds = message.labelIds
    if (message.threadId && account.email) {
      out.viewUrl = `https://mail.google.com/mail/?authuser=${encodeURIComponent(account.email)}#all/${message.threadId}`
    }
    return out
  }

  checkSize(attachments) {
    if (attachmentBytes(attachments) > MAX_BYTES) {
      throw new GmailError('The attachments add up to more than 25 MB, which is more than Gmail sends. Share big files with a Drive link instead.', {
        code: 'too_big'
      })
    }
  }

  /** Google's send_message: a new message, or an existing draft by draftId. */
  async sendMessage(account, args) {
    if (args.draftId) return this.sendDraft(account, args.draftId)
    if (![args.to, args.cc, args.bcc].some((v) => Array.isArray(v) ? v.length : v)) {
      throw new GmailError('Add at least one recipient in to, cc or bcc (or pass draftId to send a draft).', { code: 'bad_input' })
    }
    const attachments = args.attachments ?? []
    this.checkSize(attachments)
    let threadId
    let inReplyTo
    let references
    let subject = args.subject ?? ''
    const replyId = args.replyToMessageId ?? (args.replyThreadId ? await this.lastMessageId(account, args.replyThreadId) : undefined)
    if (replyId) {
      const original = await this.metadata(account, replyId, ['Subject', 'Message-ID', 'References'])
      threadId = original.threadId
      const parent = header(original, 'Message-ID')
      if (parent) {
        inReplyTo = parent
        references = [header(original, 'References'), parent].filter(Boolean).join(' ')
      }
      if (!subject) subject = reSubject(header(original, 'Subject'))
    }
    if (args.replyThreadId) threadId = args.replyThreadId
    const parts = await this.addSignature(account, args, { text: args.body ?? '', html: args.htmlBody })
    const mime = buildMime({ to: args.to, cc: args.cc, bcc: args.bcc, subject, text: parts.text, html: parts.html, attachments, inReplyTo, references, boundary: this.boundary })
    return this.send(account, mime, threadId)
  }

  async lastMessageId(account, threadId) {
    const thread = await this.request(account, `/threads/${encodeURIComponent(threadId)}`, { query: { format: 'minimal' } })
    const messages = (thread.messages ?? []).filter((m) => !(m.labelIds ?? []).some((l) => l === 'DRAFT' || l === 'TRASH'))
    if (!messages.length) throw new GmailError(`Thread ${threadId} has no messages to reply to.`, { code: 'bad_input' })
    return messages[messages.length - 1].id
  }

  /** Google's reply: to the sender (or everyone with replyAll), in the same thread. */
  async reply(account, args) {
    if (!args.body && !args.htmlBody) throw new GmailError('Write the reply in body or htmlBody.', { code: 'bad_input' })
    const attachments = args.attachments ?? []
    this.checkSize(attachments)
    const original = await this.metadata(account, args.messageId, ['From', 'Reply-To', 'To', 'Cc', 'Subject', 'Message-ID', 'References'])
    const own = (address) => sameEmail(bareAddress(address), account.email)
    let to = args.to?.length ? args.to : addressesOf(header(original, 'Reply-To') || header(original, 'From'))
    let cc = args.cc
    if (!args.to?.length && to.every(own)) to = addressesOf(header(original, 'To')) // replying to a message you sent: go to its recipients
    if (args.replyAll && !args.cc?.length) {
      const taken = new Set(to.map((a) => bareAddress(a).toLowerCase()))
      cc = [...addressesOf(header(original, 'To')), ...addressesOf(header(original, 'Cc'))].filter((address) => {
        const bare = address.toLowerCase()
        if (own(address) || taken.has(bare)) return false
        taken.add(bare)
        return true
      })
    }
    const parent = header(original, 'Message-ID')
    const parts = await this.addSignature(account, args, { text: args.body ?? '', html: args.htmlBody })
    const mime = buildMime({
      to,
      cc,
      bcc: args.bcc,
      subject: reSubject(header(original, 'Subject')),
      text: parts.text,
      html: parts.html,
      attachments,
      inReplyTo: parent,
      references: [header(original, 'References'), parent].filter(Boolean).join(' ') || undefined,
      boundary: this.boundary
    })
    return this.send(account, mime, original.threadId)
  }

  /** Google's forward: the original message quoted below your note, with its attachments. */
  async forward(account, args) {
    if (![args.to, args.cc, args.bcc].some((v) => v?.length)) {
      throw new GmailError('Add at least one recipient in to, cc or bcc.', { code: 'bad_input' })
    }
    const original = await this.fullMessage(account, args.messageId)
    const { text: originalText, html: originalHtml, files } = readBody(original.payload)
    const fetched = []
    for (const file of files) {
      const data = file.data ?? (await this.attachmentData(account, args.messageId, file.attachmentId))
      fetched.push({
        content: Buffer.from(data ?? '', 'base64url'),
        filename: file.filename,
        mimeType: file.mimeType,
        inline: Boolean(file.contentId),
        contentId: file.contentId
      })
    }
    // New inline images use cid:attN by their place in args.attachments; the original's keep their own Content-ID.
    const added = (args.attachments ?? []).map((a, i) => ({ ...a, contentId: `att${i}` }))
    const attachments = [...fetched, ...added]
    this.checkSize(attachments)
    const facts = [
      ['From', header(original, 'From')],
      ['Date', header(original, 'Date')],
      ['Subject', header(original, 'Subject')],
      ['To', header(original, 'To')],
      ['Cc', header(original, 'Cc')]
    ].filter(([, value]) => value)
    const note = args.forwardText ?? (args.htmlBody ? htmlToText(args.htmlBody) : '')
    const text = `${note ? `${note}\n\n` : ''}---------- Forwarded message ---------\n${facts.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${originalText || htmlToText(originalHtml)}`
    let html
    if (args.htmlBody || originalHtml) {
      const noteHtml = args.htmlBody ?? (args.forwardText ? escapeHtml(args.forwardText).replace(/\n/g, '<br>') : '')
      html = `${noteHtml ? `${noteHtml}<br><br>` : ''}<div class="gmail_quote">---------- Forwarded message ---------<br>${facts
        .map(([k, v]) => `${k}: ${escapeHtml(v)}`)
        .join('<br>')}<br><br>${originalHtml || escapeHtml(originalText).replace(/\n/g, '<br>')}</div>`
    }
    const parts = await this.addSignature(account, args, { text, html })
    const subject = header(original, 'Subject') ?? ''
    const mime = buildMime({
      to: args.to,
      cc: args.cc,
      bcc: args.bcc,
      subject: /^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`,
      text: parts.text,
      html: parts.html,
      attachments,
      boundary: this.boundary
    })
    return { ...(await this.send(account, mime)), originalMessageId: args.messageId }
  }
}

export const header = (message, name) =>
  (message?.payload ?? message)?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value

export const reSubject = (subject) => {
  const s = subject ?? ''
  return /^re:/i.test(s) ? s : `Re: ${s}`
}

/** Plain email addresses from a decoded address header; display names are dropped, so nothing needs re-encoding. */
export const addressesOf = (value) =>
  splitAddresses(value)
    .map((address) => address.replace(/^[^"<>@,]*:\s*/, '').replace(/;\s*$/, '')) // group syntax: "team: a@x, b@y;"
    .map(bareAddress)
    .filter((address) => /^[^\s@<>",]+@[^\s@<>",]+$/.test(address))

export const bareAddress = (address) => {
  const value = String(address ?? '').trim()
  return (value.match(/<([^>]+)>/)?.[1] ?? value).trim()
}

/** Splits an address header on commas (and group-ending semicolons) outside quotes and angle brackets. */
export function splitAddresses(value) {
  const out = []
  let current = ''
  let quoted = false
  let angle = false
  for (const ch of String(value ?? '')) {
    if (ch === '"') quoted = !quoted
    else if (!quoted && ch === '<') angle = true
    else if (!quoted && ch === '>') angle = false
    if ((ch === ',' || ch === ';') && !quoted && !angle) {
      if (current.trim()) out.push(current.trim())
      current = ''
    } else current += ch
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function readBody(payload) {
  let text = ''
  let html = ''
  const files = []
  const walk = (part) => {
    if (!part) return
    if (part.filename && (part.body?.attachmentId || part.body?.data)) {
      const contentId = header(part, 'Content-ID')?.replace(/^\s*<|>\s*$/g, '')
      const inline = contentId && !/^\s*attachment/i.test(header(part, 'Content-Disposition') ?? '')
      files.push({
        filename: part.filename,
        mimeType: part.mimeType,
        attachmentId: part.body.attachmentId,
        data: part.body.attachmentId ? undefined : part.body.data,
        contentId: inline ? contentId : undefined
      })
    } else if (part.body?.data) {
      const decoded = decodeText(Buffer.from(part.body.data, 'base64url'), header(part, 'Content-Type'))
      if (part.mimeType === 'text/plain' && !text) text = decoded
      else if (part.mimeType === 'text/html' && !html) html = decoded
    }
    for (const child of part.parts ?? []) walk(child)
  }
  walk(payload)
  return { text, html, files }
}

/** Decodes a text part in its own charset (Gmail hands back the part's original bytes); UTF-8 when unknown. */
export function decodeText(bytes, contentType) {
  const charset = /charset="?([^";\s]+)"?/i.exec(contentType ?? '')?.[1]
  if (charset) {
    try {
      return new TextDecoder(charset).decode(bytes)
    } catch {
      // unknown label: fall through to UTF-8
    }
  }
  return bytes.toString('utf8')
}
