// Reads the Yahoo accounts Mousse passes in.
//
// YAHOO_ACCOUNTS (from the `accounts` setting) is a JSON string:
//   {"v":1,"default":"me@yahoo.com","accounts":[
//     {"email":"me@yahoo.com","method":"app-password","appPassword":"…","addedAt":"ISO"}]}
// It is empty or missing while nobody has connected an account.

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
export const sameEmail = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

/**
 * @returns {{ accounts: Array<object>, defaultAccount: object | undefined, problem: string | undefined }}
 * Each account: { key, email, method, appPassword }. `problem` is set when YAHOO_ACCOUNTS was present but unreadable.
 */
export function parseAccounts(env = {}) {
  const raw = text(env.YAHOO_ACCOUNTS)
  if (!raw) return { accounts: [], defaultAccount: undefined, problem: undefined }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { accounts: [], defaultAccount: undefined, problem: 'not valid JSON' }
  }
  if (!Array.isArray(parsed?.accounts)) return { accounts: [], defaultAccount: undefined, problem: 'no account list' }
  const accounts = []
  for (const row of parsed.accounts) {
    const email = text(row?.email)
    if (!email || accounts.some((a) => sameEmail(a.email, email))) continue
    accounts.push({
      key: email.toLowerCase(),
      email,
      method: text(row.method) ?? 'app-password',
      appPassword: typeof row.appPassword === 'string' ? row.appPassword.replace(/\s+/g, '') : ''
    })
  }
  return { accounts, defaultAccount: accounts.find((a) => sameEmail(a.email, parsed.default)) ?? accounts[0], problem: undefined }
}

const OTHER_SERVICES = [
  [/^(gmail|googlemail)\.com$/, 'Gmail'],
  [/^(outlook|hotmail|live|msn)\.[a-z.]+$/, 'Outlook'],
  [/^(icloud|me|mac)\.com$/, 'iCloud'],
  [/^(aol|aim)\.[a-z.]+$/, 'AOL'],
  [/^(proton|protonmail)\.[a-z.]+$|^pm\.me$/, 'Proton'],
  [/^yahoo\.co\.jp$/, 'Yahoo! JAPAN']
]

/** The mail service an address clearly belongs to when it isn't Yahoo. Partner and own domains can't be told, so they pass. */
export function otherService(email) {
  const domain = String(email ?? '').split('@').pop().toLowerCase()
  return OTHER_SERVICES.find(([pattern]) => pattern.test(domain))?.[1]
}
