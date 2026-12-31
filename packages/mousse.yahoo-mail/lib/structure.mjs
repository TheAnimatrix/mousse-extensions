// The attachments of a message from its BODYSTRUCTURE (RFC 3501 7.4.2), so they can be listed without downloading them.
import { decodeWords, parseParams } from './mime-parse.mjs'

const str = (value) => (value == null ? '' : Buffer.isBuffer(value) ? value.toString('utf8') : String(value))

/** ["name", "a.pdf", "charset", "x"] → { name, charset }, with RFC 2231 forms ("filename*") decoded. */
function params(list) {
  if (!Array.isArray(list)) return {}
  const pieces = []
  for (let i = 0; i + 1 < list.length; i += 2) pieces.push(`${str(list[i])}="${str(list[i + 1]).replace(/["\\]/g, '\\$&')}"`)
  return parseParams(`x; ${pieces.join('; ')}`).params
}

const isDisposition = (field) => Array.isArray(field) && typeof field[0] === 'string' && /^(attachment|inline)$/i.test(field[0]) && (field[1] == null || Array.isArray(field[1]))

/** @returns {Array<{ filename: string, mimeType: string, size: number }>} */
export function attachmentsOf(structure) {
  const out = []
  const walk = (part) => {
    if (!Array.isArray(part) || !part.length) return
    if (Array.isArray(part[0])) {
      for (const child of part) {
        if (!Array.isArray(child)) break // the children end at the subtype
        walk(child)
      }
      return
    }
    const mimeType = `${str(part[0])}/${str(part[1])}`.toLowerCase()
    const disposition = part.slice(7).find(isDisposition)
    const given = params(disposition?.[1])
    const filename = decodeWords(given.filename ?? params(part[2]).name ?? '')
    const attached = /^attachment$/i.test(str(disposition?.[0]))
    if (!filename && !attached && mimeType !== 'message/rfc822') return
    const encoded = Number(part[6]) || 0
    out.push({
      filename: filename || (mimeType === 'message/rfc822' ? 'message.eml' : ''),
      mimeType,
      size: /^base64$/i.test(str(part[5])) ? Math.floor((encoded * 57) / 78) : encoded // 57 bytes per 78-character line
    })
  }
  walk(structure)
  return out
}
