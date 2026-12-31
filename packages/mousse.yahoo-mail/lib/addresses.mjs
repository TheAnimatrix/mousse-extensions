// Address headers and subjects.
import { badInput } from './errors.mjs'

export const header = (part, name) => part?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value

export const reSubject = (subject) => (/^re:/i.test(subject ?? '') ? subject : `Re: ${subject ?? ''}`)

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

const isAddress = (address) => /^[^\s@<>",]+@[^\s@<>",]+$/.test(address)
const ungroup = (address) => address.replace(/^[^"<>@,]*:\s*/, '').replace(/;\s*$/, '') // "team: a@x, b@y;"

/** Plain email addresses of a decoded address header. */
export const addressesOf = (value) => splitAddresses(value).map(ungroup).map(bareAddress).filter(isAddress)

/** The addresses of a header as { email, name? }. */
export function peopleOf(value) {
  return splitAddresses(value)
    .map(ungroup)
    .map((entry) => {
      const email = bareAddress(entry)
      const name = /^\s*"?(.*?)"?\s*<[^>]+>\s*$/.exec(entry)?.[1]?.replace(/\\(.)/g, '$1').trim()
      return { email, ...(name && name !== email ? { name } : {}) }
    })
    .filter((person) => isAddress(person.email))
}

/** Addresses given to a tool, as plain addresses; refuses one that isn't an address instead of leaving it out. */
export function recipients(value, field) {
  const out = []
  for (const entry of Array.isArray(value) ? value : value ? [value] : []) {
    for (const piece of splitAddresses(entry)) {
      const email = bareAddress(piece)
      if (!isAddress(email) || /[^\x21-\x7e]/.test(email)) throw badInput(`"${piece}" in ${field} isn't an email address.`)
      if (!out.some((e) => e.toLowerCase() === email.toLowerCase())) out.push(email)
    }
  }
  return out
}
