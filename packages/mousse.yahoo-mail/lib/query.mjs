// Turns a search written the way people know it from webmail (from:asha is:unread newer_than:2d "exact words") into
// IMAP SEARCH keys, plus the two things IMAP can't search for: which folders to look in, and attachments.
//
// The query becomes an "and" of "or" groups. IMAP then needs no parentheses, only its prefix OR and NOT.
import { badInput } from './errors.mjs'
import { quote } from './imap.mjs'

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')
const DAY = 86_400_000
const MAX_GROUPS = 64

/** 7-Dec-2026, in UTC: Yahoo keeps its dates in UTC. */
export const imapDate = (ms) => {
  const d = new Date(ms)
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`
}

export const OPERATORS =
  'from: to: cc: bcc: subject: in: (a folder, or anywhere) is:unread is:read is:starred is:unstarred is:answered is:unanswered has:attachment filename: after: before: on: newer_than:7d older_than:1m larger:5M smaller:1M rfc822msgid: "exact words" OR - ( )'

function tokenize(query) {
  const out = []
  let i = 0
  while (i < query.length) {
    const c = query[i]
    if (/\s/.test(c)) i++
    else if ('(){}'.includes(c)) {
      out.push({ t: c })
      i++
    } else if (c === '-' && i + 1 < query.length && !/\s/.test(query[i + 1])) {
      out.push({ t: '-' })
      i++
    } else if (c === '"') {
      const end = query.indexOf('"', i + 1)
      const stop = end < 0 ? query.length : end
      out.push({ t: 'word', v: query.slice(i + 1, stop), quoted: true })
      i = stop + 1
    } else {
      const op = /^([a-z][a-z0-9_]*):/i.exec(query.slice(i))
      if (op && !/^:\/\//.test(query.slice(i + op[0].length - 1))) {
        out.push({ t: 'op', v: op[1].toLowerCase() })
        i += op[0].length
        continue
      }
      const word = /^[^\s(){}"]+/.exec(query.slice(i))[0]
      out.push({ t: 'word', v: word })
      i += word.length
    }
  }
  return out
}

const TEXT_KEYS = { from: 'FROM', to: 'TO', cc: 'CC', bcc: 'BCC', subject: 'SUBJECT', text: 'TEXT' }

function day(value, op) {
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value)
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN
  if (!m || new Date(ms).getUTCMonth() !== Number(m[2]) - 1) throw badInput(`${op}:${value} needs a date like ${op}:2026/12/31.`)
  return ms
}

function ago(value, op, now) {
  const m = /^(\d{1,5})([hdwmy])$/i.exec(value)
  if (!m) throw badInput(`${op}:${value} needs a length of time like ${op}:7d (h, d, w, m or y).`)
  const n = Number(m[1])
  const unit = m[2].toLowerCase()
  if (unit === 'h') return now - n * 3_600_000
  if (unit === 'd') return now - n * DAY
  if (unit === 'w') return now - n * 7 * DAY
  const d = new Date(now)
  const month = d.getUTCMonth() - (unit === 'm' ? n : n * 12)
  const last = new Date(Date.UTC(d.getUTCFullYear(), month + 1, 0)).getUTCDate()
  return Date.UTC(d.getUTCFullYear(), month, Math.min(d.getUTCDate(), last))
}

function bytes(value, op) {
  const m = /^(\d+)([km])?b?$/i.exec(value)
  if (!m) throw badInput(`${op}:${value} needs a size like ${op}:5M.`)
  return Number(m[1]) * ({ k: 1024, m: 1024 * 1024 }[m[2]?.toLowerCase()] ?? 1)
}

const FLAGS = {
  unread: ['UNSEEN', 'SEEN'],
  read: ['SEEN', 'UNSEEN'],
  starred: ['FLAGGED', 'UNFLAGGED'],
  flagged: ['FLAGGED', 'UNFLAGGED'],
  unstarred: ['UNFLAGGED', 'FLAGGED'],
  answered: ['ANSWERED', 'UNANSWERED'],
  replied: ['ANSWERED', 'UNANSWERED'],
  unanswered: ['UNANSWERED', 'ANSWERED']
}

/** One condition: { yes, no } (IMAP keys for it and for its opposite), { folder } or { file }. */
function condition(op, value, { email, now }) {
  const flag = (yes, no) => ({ yes: [yes], no: [no] })
  if (TEXT_KEYS[op]) {
    const wanted = value.toLowerCase() === 'me' && ['from', 'to', 'cc', 'bcc'].includes(op) ? email : value
    const key = [TEXT_KEYS[op], quote(wanted)]
    return { yes: key, no: ['NOT', ...key], words: op === 'subject' || op === 'text' }
  }
  switch (op) {
    case 'in':
    case 'folder':
    case 'label':
      return { folder: value }
    case 'is':
      if (FLAGS[value.toLowerCase()]) return flag(...FLAGS[value.toLowerCase()])
      break
    case 'has':
      if (/^attachments?$/i.test(value)) return { file: '' }
      break
    case 'filename':
      return { file: value.toLowerCase() }
    case 'after':
    case 'newer':
    case 'since': {
      const d = imapDate(day(value, op))
      return flag(`SINCE ${d}`, `BEFORE ${d}`)
    }
    case 'before':
    case 'older': {
      const d = imapDate(day(value, op))
      return flag(`BEFORE ${d}`, `SINCE ${d}`)
    }
    case 'on': {
      const d = imapDate(day(value, op))
      return flag(`ON ${d}`, `NOT ON ${d}`)
    }
    case 'newer_than': {
      const d = imapDate(ago(value, op, now))
      return flag(`SINCE ${d}`, `BEFORE ${d}`)
    }
    case 'older_than': {
      const d = imapDate(ago(value, op, now))
      return flag(`BEFORE ${d}`, `SINCE ${d}`)
    }
    case 'larger':
      return flag(`LARGER ${bytes(value, op)}`, `NOT LARGER ${bytes(value, op)}`)
    case 'smaller':
      return flag(`SMALLER ${bytes(value, op)}`, `NOT SMALLER ${bytes(value, op)}`)
    case 'rfc822msgid': {
      const key = ['HEADER Message-ID', quote(`<${value.replace(/^<|>$/g, '')}>`)]
      return { yes: key, no: ['NOT', ...key] }
    }
  }
  throw badInput(`Yahoo Mail can't search for ${op}:${value}. What works: ${OPERATORS}`)
}

function parse(tokens, context) {
  let i = 0
  const peek = () => tokens[i]
  const isOr = (token) => token?.t === 'word' && !token.quoted && token.v === 'OR'

  const either = (op, close) => {
    const options = [all(op, close)]
    while (isOr(peek())) {
      i++
      options.push(all(op, close))
    }
    return options.length === 1 ? options[0] : { or: options }
  }
  const all = (op, close) => {
    const parts = []
    while (peek() && peek().t !== close && !isOr(peek())) {
      if (peek().t === 'word' && !peek().quoted && peek().v === 'AND') i++
      else parts.push(term(op))
    }
    if (!parts.length) throw badInput('Part of this search is empty: check its OR and its parentheses.')
    return { and: parts }
  }
  const group = (op) => {
    const open = tokens[i++].t
    const close = open === '(' ? ')' : '}'
    let node
    if (open === '(') node = either(op, close)
    else {
      const options = []
      while (peek() && peek().t !== close) {
        if (isOr(peek())) i++
        else options.push(term(op))
      }
      node = { or: options }
    }
    if (peek()?.t !== close || (node.or && !node.or.length)) throw badInput(`This search has a ${open} without its ${close}.`)
    i++
    return node
  }
  const term = (op) => {
    const token = peek()
    if (token.t === '-') {
      i++
      if (!peek() || peek().t === ')' || peek().t === '}') throw badInput('A - needs something after it.')
      return { not: term(op) }
    }
    if (token.t === '(' || token.t === '{') return group(op)
    if (token.t === ')' || token.t === '}') throw badInput(`This search has a ${token.t} too many.`)
    i++
    if (token.t === 'word') {
      if (!token.v.trim()) throw badInput('This search has empty quotes.')
      return { is: condition(op, token.v, context) }
    }
    const value = peek()
    if (value?.t === '(' || value?.t === '{') return group(token.v)
    if (value?.t !== 'word' || !value.v.trim()) throw badInput(`${token.v}: needs something after it.`)
    i++
    return { is: condition(token.v, value.v, context) }
  }

  const tree = either('text')
  if (peek()) throw badInput(`This search has a ${peek().t} too many.`)
  return tree
}

/** The tree as an "and" of "or" groups of { is, not }. */
function groupsOf(node, negated = false) {
  if (node.is) return [[{ is: node.is, not: negated }]]
  if (node.not) return groupsOf(node.not, !negated)
  const children = (node.and ?? node.or).map((child) => groupsOf(child, negated))
  if (Boolean(node.and) !== negated) return children.flat()
  const product = children.reduce((left, right) => {
    const out = left.flatMap((a) => right.map((b) => [...a, ...b]))
    if (out.length > MAX_GROUPS) throw badInput('This search is too complicated for Yahoo Mail. Split it into smaller searches.')
    return out
  })
  return product
}

/**
 * @returns {{ keys: Array<string | { literal: Buffer }>, folders: string[] | undefined, notFolders: string[],
 *   files: Array<{ name: string, not: boolean }>, unreadOnly: boolean, words: boolean }}
 * `keys` is empty when everything matches; `folders` is undefined when the query names none.
 */
export function parseQuery(query, { email, now = Date.now() } = {}) {
  const out = { keys: [], folders: undefined, notFolders: [], files: [], unreadOnly: false, words: false }
  const tokens = tokenize(String(query ?? ''))
  if (!tokens.length) return out
  for (const group of groupsOf(parse(tokens, { email, now }))) {
    if (group.some((c) => c.is.folder !== undefined)) {
      if (!group.every((c) => c.is.folder !== undefined && c.not === group[0].not) || (group[0].not && group.length > 1)) {
        throw badInput('in: can only be combined with other folders in an OR, like in:inbox OR in:archive.')
      }
      const names = group.map((c) => c.is.folder)
      if (group[0].not) out.notFolders.push(...names)
      else if (out.folders) throw badInput('A mail is in one folder only: join folders with OR, like in:inbox OR in:archive.')
      else out.folders = names
      continue
    }
    if (group.some((c) => c.is.file !== undefined)) {
      if (group.length > 1) throw badInput("has:attachment and filename: can't be part of an OR here. Search twice instead.")
      out.files.push({ name: group[0].is.file, not: group[0].not })
      continue
    }
    if (group.some((c) => c.is.words)) out.words = true
    const keys = group.map((c) => (c.not ? c.is.no : c.is.yes))
    if (keys.length === 1 && keys[0][0] === 'UNSEEN') out.unreadOnly = true
    keys.forEach((key, i) => {
      if (i < keys.length - 1) out.keys.push('OR')
      out.keys.push(...key)
    })
  }
  if (out.keys.some((k) => typeof k !== 'string')) out.keys.unshift('CHARSET UTF-8')
  return out
}
