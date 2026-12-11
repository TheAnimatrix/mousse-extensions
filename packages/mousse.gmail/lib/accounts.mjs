// Reads the Gmail accounts Mousse passes in.
//
// GMAIL_ACCOUNTS (from the `accounts` setting) is a JSON string:
//   {"v":1,"default":"me@gmail.com","accounts":[
//     {"email":"me@gmail.com","method":"google","clientId":"…","clientSecret":"…","refreshToken":"…","scopes":[…],"addedAt":"ISO"},
//     {"email":"x@gmail.com","method":"app-password","appPassword":"…","addedAt":"ISO"}]}
// It may be empty or missing while nobody has signed in.
//
// The older GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET / GMAIL_REFRESH_TOKEN settings still work as one account, used only
// when GMAIL_ACCOUNTS holds none. Its email address is learned later from the Gmail profile endpoint.

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
export const sameEmail = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()

/**
 * @returns {{ accounts: Array<object>, defaultAccount: object | undefined, problem: string | undefined }}
 * Each account: { key, email, method, clientId?, clientSecret?, refreshToken?, scopes, addedAt?, legacy? }.
 * `problem` is set when GMAIL_ACCOUNTS was present but could not be read.
 */
export function parseAccounts(env = {}) {
  const accounts = []
  let problem
  let wanted
  const raw = text(env.GMAIL_ACCOUNTS)
  if (raw) {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      problem = 'not valid JSON'
    }
    if (parsed !== undefined) {
      const list = Array.isArray(parsed) ? parsed : parsed?.accounts
      if (!Array.isArray(list)) problem = 'no account list'
      else {
        wanted = text(parsed?.default)
        for (const row of list) {
          const email = text(row?.email)
          if (!email || accounts.some((a) => sameEmail(a.email, email))) continue
          const method = text(row.method) ?? 'google'
          const account = { key: email.toLowerCase(), email, method, scopes: Array.isArray(row.scopes) ? row.scopes.filter((s) => typeof s === 'string') : [] }
          if (text(row.addedAt)) account.addedAt = row.addedAt
          if (method === 'google') {
            account.clientId = text(row.clientId)
            account.clientSecret = text(row.clientSecret)
            account.refreshToken = text(row.refreshToken)
          }
          if (method === 'app-password') account.appPassword = typeof row.appPassword === 'string' ? row.appPassword.replace(/\s+/g, '') : undefined
          accounts.push(account)
        }
      }
    }
  }
  if (accounts.length === 0) {
    const clientId = text(env.GMAIL_CLIENT_ID)
    const clientSecret = text(env.GMAIL_CLIENT_SECRET)
    const refreshToken = text(env.GMAIL_REFRESH_TOKEN)
    if (clientId && clientSecret && refreshToken) {
      accounts.push({ key: 'legacy', email: undefined, method: 'google', clientId, clientSecret, refreshToken, scopes: [], legacy: true })
      problem = undefined
    }
  }
  const defaultAccount = accounts.find((a) => sameEmail(a.email, wanted)) ?? accounts[0]
  return { accounts, defaultAccount, problem }
}
